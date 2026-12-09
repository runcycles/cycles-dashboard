<script setup lang="ts">
import { ref, computed, watch } from 'vue'
import { useVirtualizer } from '@tanstack/vue-virtual'
import { useRoute, useRouter } from 'vue-router'
import type { LocationQueryValue } from 'vue-router'
import { useSort } from '../composables/useSort'
import { useDebouncedRef } from '../composables/useDebouncedRef'
import { useTerminalAwareList } from '../composables/useTerminalAwareList'
import { useListExport } from '../composables/useListExport'
import { freezeBudget, unfreezeBudget, updateBudgetConfig } from '../api/client'
import { COMMIT_OVERAGE_POLICIES } from '../types'
import { tenantFromScope } from '../utils/safe'
import { stringParam } from '../utils/dateParam'
import { useAuthStore } from '../stores/auth'
import type { BudgetLedger, BudgetBulkActionResponse } from '../types'
import StatusBadge from '../components/StatusBadge.vue'
import UtilizationBar from '../components/UtilizationBar.vue'
import PageHeader from '../components/PageHeader.vue'
import SortHeader from '../components/SortHeader.vue'
import TenantLink from '../components/TenantLink.vue'
import EmptyState from '../components/EmptyState.vue'
import LoadingSkeleton from '../components/LoadingSkeleton.vue'
import InlineErrorBanner from '../components/InlineErrorBanner.vue'
import ExportDialog from '../components/ExportDialog.vue'
import ExportProgressOverlay from '../components/ExportProgressOverlay.vue'
import DownloadIcon from '../components/icons/DownloadIcon.vue'
import CloseIcon from '../components/icons/CloseIcon.vue'
import BackArrowIcon from '../components/icons/BackArrowIcon.vue'
import Spinner from '../components/icons/Spinner.vue'
import ConfirmAction from '../components/ConfirmAction.vue'
import FormDialog from '../components/FormDialog.vue'
import BudgetDetailPanel from '../components/BudgetDetailPanel.vue'
import BudgetFundingDialog from '../components/BudgetFundingDialog.vue'
import RowActionsMenu from '../components/RowActionsMenu.vue'
import { writeClipboardJson } from '../utils/clipboard'
import BulkActionPreviewDialog from '../components/BulkActionPreviewDialog.vue'
import BulkActionResultDialog from '../components/BulkActionResultDialog.vue'
import { rateLimitedBatch } from '../utils/rateLimitedBatch'
import { synthesizeRowSelectBulkResult } from '../utils/rowSelectBulkResult'
import type { RowSelectBulkResponse } from '../utils/rowSelectBulkResult'
import { useToast } from '../composables/useToast'
import { toMessage } from '../utils/errors'
import {
  BUDGET_FUNDING_REFRESH_WARNING,
  BUDGET_FUNDING_SUCCESS,
  useBudgetFunding,
} from '../composables/useBudgetFunding'
import { useBudgetFilterBulk } from '../composables/useBudgetFilterBulk'
import { useBudgetData } from '../composables/useBudgetData'
import type { AppliedQuerySnapshot } from '../composables/useAppliedQuery'

const toast = useToast()

const route = useRoute()
const router = useRouter()
const auth = useAuthStore()
const canManage = computed(() => auth.capabilities?.manage_budgets !== false)

const isDetail = computed(() => !!route.query.scope && !!route.query.unit)
// stringParam, not bare `as string` casts (here and below): a
// duplicated param (?search=a&search=b) hydrates as an ARRAY and the
// downstream string ops would misfire or throw — the normalizer takes
// the first string element instead.
const activeFilter = computed(() => stringParam(route.query.filter))
const isCrossTenantFilter = computed(() => activeFilter.value === 'over_limit' || activeFilter.value === 'has_debt')

// Hydrate from ?tenant_id=<id> so deep-links from BulkActionResultDialog's
// "View budget" link land on the right tenant's budget list (per-row
// triage from a bulk-action result → specific ledger row). Query key
// is `tenant_id` for consistency with AuditView's filter deep-links.
const selectedTenant = ref(stringParam(route.query.tenant_id))

// Read-side acquisition is isolated from the view's filter and presentation
// ownership. The getters are intentionally evaluated only when a load starts;
// by then every filter/sort ref declared below has completed setup.
const {
  tenants,
  tenantsError,
  budgets,
  initialLoadDone,
  hasMore,
  nextCursor,
  loadingMore,
  listLoading,
  resultsMatchAppliedFilters,
  error,
  detail,
  detailEvents,
  detailEventsCursor,
  detailEventsHasMore,
  detailEventsLoadingMore,
  appliedListParams,
  snapshotListQuery,
  ownsListQuery,
  fetchListPage,
  refreshList,
  loadListMode,
  applyListParams,
  loadMore,
  loadDetail,
  loadMoreDetailEvents,
  invalidateList,
  invalidateDetail,
  reportError,
  dismissError,
  dismissTenantsError,
  refresh,
  isLoading,
  lastSuccessAt,
} = useBudgetData({
  isDetail: () => isDetail.value,
  getListParams: () => buildListParams(),
  getDetailTarget: () => ({
    scope: stringParam(route.query.scope),
    unit: stringParam(route.query.unit),
  }),
})

// Default sort: highest utilization first. Operators triaging budgets
// care about "which scopes are closest to running dry", not when a
// ledger was provisioned — the near-exhausted rows are the actionable
// ones. Clicking any header switches to that column's natural order.
// V4 stage 2: server-side sort. All sort columns map cleanly to the
// admin-plane spec's listBudgets sort_by enum
// (tenant_id, scope, unit, status, commit_overage_policy, utilization,
// debt). onChange re-fetches page 1 because the cursor is bound to the
// (sort_by, sort_dir, filters) tuple — reusing a cursor under a new sort
// order returns 400 CURSOR_SORT_MISMATCH on 0.1.25.12+.
const { sortKey, sortDir, toggle, sorted: columnSortedBudgets } = useSort(
  budgets,
  'utilization',
  'desc',
  {
    utilization: (b: BudgetLedger) => b.allocated.amount > 0 ? (b.allocated.amount - b.remaining.amount) / b.allocated.amount : 0,
    debt: (b: BudgetLedger) => b.debt?.amount ?? 0,
    tenant_id: (b: BudgetLedger) => b.tenant_id || '',
  },
  { serverSide: true, onChange: () => { void applyListParams() } },
)

const filterStatus = ref(stringParam(route.query.status))
const filterUnit = ref('')
const filterScope = ref('')

// v0.1.25.46: hide CLOSED budgets by default. Under the utilization-desc
// default sort, a freshly-closed budget was pinned at the top of the
// list — no operator action remaining (CLOSED is terminal) but visually
// indistinguishable from a high-util ACTIVE one that does need attention.
// Toggle state mirrors to the URL. Picking status=CLOSED explicitly
// auto-shows closed budgets even with the toggle off.
const {
  includeTerminal,
  showTerminal,
  visibleRows: sortedBudgets,
  terminalCount: hiddenTerminalCount,
  terminalVerb,
  isTerminal: isTerminalBudget,
} = useTerminalAwareList<BudgetLedger>({
  kind: 'budget',
  source: columnSortedBudgets,
  statusOf: b => b.status,
  explicitStatus: filterStatus,
  route,
  router,
})
// v0.1.25.21 (#9): utilization range filter. Captures the common ops
// query "show me budgets at >X%" without the user having to eyeball
// the utilization bars row by row.
//
// Type is `number | string` because Vue 3's v-model on
// `<input type="number">` auto-coerces user input to a number once
// they type — even when initialized as ''. Initial empty string ('')
// stays a string until they touch the input. Per the v0.1.25.19
// `Fund Budget Execute` regression: never call string methods on a
// v-model'd number-input value. We treat both at consumption.
// Hydrate from ?utilization_min=<pct>&utilization_max=<pct>. URL
// contract is integer percent (0–100) for operator readability —
// matches the input placeholder "min"/"max" labels and lets the
// Overview utilization donut's drill-down land on a pre-filtered
// list. Sanitized: only finite values in [0, 100] seed the filter.
function parseUtilPct(v: unknown): number | string {
  if (v === undefined || v === null || v === '') return ''
  const n = Number(v)
  if (!Number.isFinite(n)) return ''
  return Math.max(0, Math.min(100, n))
}
const filterUtilMin = ref<number | string>(parseUtilPct(route.query.utilization_min))
const filterUtilMax = ref<number | string>(parseUtilPct(route.query.utilization_max))
// cycles-governance-admin v0.1.25.21: free-text `search` query param
// on listBudgets (case-insensitive substring match on tenant_id +
// scope). Distinct from `scope_prefix` (kept as-is) — scope_prefix is
// a PREFIX match bound to scope only; search is a SUBSTRING match
// across tenant_id + scope together. Both combine with AND on the
// server when set. Debounced with the existing 300ms cadence so a
// 20-char filter doesn't fire 20 fetches.
//
// Hydrate from ?search=<scope> so BulkActionResultDialog's "View
// budget" deep-link lands on the matching row. The server's search
// matches tenant_id + scope only (NOT ledger_id — verified against
// BudgetListFilters.java#search), so the dialog passes the scope
// label from labelById as the search term, not the opaque UUID.
const search = ref(stringParam(route.query.search))

// V5 (Phase 3): debounced refs so filter auto-applies 300ms after
// the operator stops typing. Pre-fix, the form relied on @change
// (fires only on blur) + @keyup.enter — meaning a typo'd filter
// that the operator then clicks-off-of would fire a stale request,
// or the list wouldn't update at all until explicit submit. Debounced
// watchers give the same zero-click-submit behavior for all three
// text/numeric inputs.
const DEBOUNCE_MS = 300
const debouncedFilterScope = useDebouncedRef(filterScope, DEBOUNCE_MS)

const SCOPE_PREFIX_HINT = 'Whole segments only; use Search for partial names.'
// Admin 0.1.25.60 made scope_prefix segment-bounded, so an empty list
// with a scope prefix set is often a half-typed segment. The hint only
// states the rule, never a result: other filters may be what hides the
// rows, and during the debounce or a pending request the list still
// reflects the previous prefix. It points at Search; Search
// ANDs with scope_prefix on the server, so the prefix must be cleared.
const emptyHint = computed(() => {
  // The over-limit / has-debt views hide the Scope prefix and Search
  // boxes, so don't point at controls the operator can't see.
  if (filterScope.value && !isCrossTenantFilter.value) {
    return 'Scope prefix matches whole path segments; for a partial name, clear Scope prefix and use Search.'
  }
  if (!selectedTenant.value) return 'Select a tenant to view budgets'
  return undefined
})
const debouncedFilterUtilMin = useDebouncedRef(filterUtilMin, DEBOUNCE_MS)
const debouncedFilterUtilMax = useDebouncedRef(filterUtilMax, DEBOUNCE_MS)
const debouncedSearch = useDebouncedRef(search, DEBOUNCE_MS)

const pageTitle = computed(() => {
  if (isDetail.value) return 'Budget Detail'
  if (activeFilter.value === 'over_limit') return 'Over-limit Budgets'
  if (activeFilter.value === 'has_debt') return 'Budgets with Debt'
  return 'Budgets'
})

// R2/W2 wire-up (cycles-server-admin v0.1.25.22+). /admin/budgets
// now accepts admin-key auth without a tenant_id filter and exposes
// server-side filter params: over_limit, has_debt, utilization_min,
// utilization_max. Pagination uses a composite cursor
// `{tenantId}|{ledgerId}` for cross-tenant mode, `{ledgerId}` for
// per-tenant mode. One listBudgets() call replaces the old fan-out.
//
// filterUtilMin / filterUtilMax are operator-facing PERCENTAGES (0-100)
// but the server expects RATIOS (0.0-1.0). Coerce at the wire boundary.
const PAGE_SIZE = 100

function buildListParams(): Record<string, string> {
  const params: Record<string, string> = { limit: String(PAGE_SIZE) }
  if (selectedTenant.value) params.tenant_id = selectedTenant.value
  if (filterStatus.value) params.status = filterStatus.value
  if (filterUnit.value) params.unit = filterUnit.value
  if (filterScope.value) params.scope_prefix = filterScope.value
  // Trim before sending — a search param of spaces is semantically
  // empty on the server (case-insensitive substring ILIKE), and the
  // spec requires empty → absent. Trim here so the server doesn't
  // have to.
  const q = debouncedSearch.value.trim()
  if (q) params.search = q
  if (activeFilter.value === 'over_limit') params.over_limit = 'true'
  if (activeFilter.value === 'has_debt') params.has_debt = 'true'
  const rawMin = filterUtilMin.value
  const rawMax = filterUtilMax.value
  const minSet = rawMin !== '' && rawMin !== null && rawMin !== undefined
  const maxSet = rawMax !== '' && rawMax !== null && rawMax !== undefined
  if (minSet) {
    const n = Number(rawMin)
    if (Number.isFinite(n)) params.utilization_min = String(Math.max(0, Math.min(1, n / 100)))
  }
  if (maxSet) {
    const n = Number(rawMax)
    if (Number.isFinite(n)) params.utilization_max = String(Math.max(0, Math.min(1, n / 100)))
  }
  if (sortKey.value) {
    params.sort_by = sortKey.value
    params.sort_dir = sortDir.value
  }
  return params
}

function clearFilter() {
  router.push({ name: 'budgets' })
}

// Budget freeze/unfreeze
const pendingAction = ref<{ action: 'freeze' | 'unfreeze'; scope: string; unit: string } | null>(null)

function requestFreeze(scope: string, unit: string, action: 'freeze' | 'unfreeze') {
  pendingAction.value = { action, scope, unit }
}

async function copyScope(scope: string) {
  try {
    await navigator.clipboard.writeText(scope)
    toast.success('Scope copied')
  } catch {
    toast.error('Copy failed — clipboard unavailable')
  }
}

async function copyBudgetJson(b: BudgetLedger) {
  if (await writeClipboardJson(b)) toast.success('Budget JSON copied')
  else toast.error('Copy failed — clipboard unavailable')
}

async function executeBudgetAction() {
  if (!pendingAction.value) return
  const { action, scope, unit } = pendingAction.value
  try {
    if (action === 'freeze') {
      await freezeBudget(scope, unit, 'Frozen via admin dashboard')
    } else {
      await unfreezeBudget(scope, unit, 'Unfrozen via admin dashboard')
    }
    if (isDetail.value) await loadDetail()
    else await refreshList()
    toast.success(action === 'freeze' ? 'Budget frozen' : 'Budget unfrozen')
  } catch (e) {
    const msg = toMessage(e)
    reportError(msg)
    toast.error(`${action === 'freeze' ? 'Freeze' : 'Unfreeze'} failed: ${msg}`)
  }
  finally { pendingAction.value = null }
}

// Funding mutation state is shared by the detail action and each list-row
// action. The parent supplies only mode-aware refresh and notification hooks;
// request construction, validation, idempotency, and duplicate-submit
// protection live in the focused composable.
const {
  isOpen: showFund,
  target: fundTarget,
  form: fundForm,
  loading: fundLoading,
  refreshing: fundRefreshing,
  error: fundError,
  open: openFund,
  close: closeFund,
  submit: submitFund,
} = useBudgetFunding({
  selectedTenant,
  refresh: async () => {
    if (isDetail.value) return loadDetail()
    return refreshList()
  },
  onCommitted: operation => toast.success(BUDGET_FUNDING_SUCCESS[operation]),
  onRefreshFailure: () => toast.warning(BUDGET_FUNDING_REFRESH_WARNING),
})

// Edit budget config (overdraft_limit, commit_overage_policy)
const showEditBudget = ref(false)
const editBudgetLoading = ref(false)
const editBudgetError = ref('')
const editBudgetForm = ref({ overdraft_limit: '', commit_overage_policy: '' })

function openEditBudget() {
  if (!detail.value) return
  editBudgetForm.value = {
    overdraft_limit: String(detail.value.overdraft_limit?.amount ?? '0'),
    commit_overage_policy: detail.value.commit_overage_policy || '',
  }
  editBudgetError.value = ''
  showEditBudget.value = true
}

async function submitEditBudget() {
  if (!detail.value) return
  editBudgetError.value = ''
  editBudgetLoading.value = true
  try {
    const body: Record<string, unknown> = {}
    const odLimit = Number(editBudgetForm.value.overdraft_limit)
    if (!isNaN(odLimit) && odLimit >= 0) body.overdraft_limit = { unit: detail.value.unit, amount: odLimit }
    if (editBudgetForm.value.commit_overage_policy) body.commit_overage_policy = editBudgetForm.value.commit_overage_policy
    await updateBudgetConfig(detail.value.scope, detail.value.unit, body)
    await loadDetail()
    showEditBudget.value = false
    toast.success('Budget config updated')
  } catch (e) { editBudgetError.value = toMessage(e) }
  finally { editBudgetLoading.value = false }
}

// Per-row result dialog — opens after submit iff failed[] or skipped[]
// is non-empty.
const bulkResult = ref<{
  actionVerb: string
  response: BudgetBulkActionResponse | RowSelectBulkResponse
  labelById: Record<string, string>
  // Tenant the bulk ran on — forwarded to BulkActionResultDialog so
  // each enumerated row can deep-link "View budget" / "View audit".
  // Empty string when the row-select path spans multiple tenants
  // (cross-tenant listings like over_limit / has_debt); the dialog
  // suppresses triage links when tenantId is falsy.
  tenantId: string
} | null>(null)

// Filter-apply balance mutations have a different protocol from row-select
// Freeze/Unfreeze below. The composable owns setup validation, an immutable
// preview/submit filter snapshot, bounded preview, exact-count gating,
// request construction, and refresh-after-submit. This view retains the
// filters themselves, dialogs, result overlay, routing, and polling.
const {
  isSetupOpen: showBulkSetup,
  setupForm: bulkSetupForm,
  setupError: bulkSetupError,
  hints: bulkActionHints,
  action: filterBulkAction,
  running: filterBulkRunning,
  submitError: filterBulkSubmitError,
  frozenWarning: filterBulkFrozenWarning,
  summary: filterBulkSummary,
  preview: filterBulkPreview,
  canOpen: filterBulkProtocolCanOpen,
  openSetup: openFilterBulkSetupProtocol,
  cancelSetup: cancelBulkSetup,
  submitSetup: submitBulkSetup,
  cancelPreview: cancelFilterBulk,
  execute: executeFilterBulk,
  formatActionVerb: actionVerb,
} = useBudgetFilterBulk({
  // Preview and submit must use the tuple that owns the visible rows, not a
  // live input value still waiting for its debounce/apply boundary.
  getListParams: () => ({ ...appliedListParams.value }),
  refresh: () => refreshList(),
  onResult: (result) => { bulkResult.value = result },
  onSuccess: (message) => toast.success(message),
  onError: (message) => toast.error(message),
})

const canBulkAct = computed(() => (
  resultsMatchAppliedFilters.value && filterBulkProtocolCanOpen()
))
const filterBulkButtonLabel = computed(() => {
  if (!resultsMatchAppliedFilters.value) {
    return listLoading.value ? 'Updating filters…' : 'Filters unavailable'
  }
  return canBulkAct.value ? 'Bulk action…' : 'Select a tenant to bulk-act'
})
const filterBulkButtonTitle = computed(() => {
  if (!resultsMatchAppliedFilters.value) {
    return listLoading.value
      ? 'Wait for the current filters to finish loading'
      : 'Refresh to retry the current filters'
  }
  return canBulkAct.value ? 'Apply an action to every budget matching the current filter' : ''
})

function openFilterBulkSetup() {
  if (!resultsMatchAppliedFilters.value) return
  openFilterBulkSetupProtocol()
}

// ─── Row-select bulk path (v0.1.25.36). Sibling of the filter-apply
//     path above. Freeze / Unfreeze aren't in the server-side
//     BUDGET_BULK_ACTIONS enum (spec v0.1.25.26 limits that enum to
//     the 5 balance-mutation actions), so bulk freeze/unfreeze fans out
//     over the per-row freezeBudget / unfreezeBudget wrappers via
//     rateLimitedBatch (bounded concurrency + 429 backoff). Pattern
//     mirrors TenantsView / WebhooksView row-select exactly.
const selected = ref<Set<string>>(new Set())
// Clear selection when any filter changes so a now-hidden row can't
// stay selected and get bulk-acted on. Watch the RAW (non-debounced)
// refs so the selection clears the instant the operator types, not
// after the 300ms debounce.
watch(
  [selectedTenant, filterStatus, filterUnit, filterScope, search, filterUtilMin, filterUtilMax],
  () => { selected.value = new Set() },
)
// P1-M4: route.query.filter drives the server-side `over_limit` /
// `has_debt` params (see buildListParams). Pre-fix, this watcher only
// cleared the selection — the nextCursor stayed live, still scoped to
// the previous filter. A subsequent Load-more click would send the old
// cursor against the new filter, which the server rejects with a
// filter-hash mismatch (and on lenient servers appends rows from the
// wrong filter). Advancing the applied tuple invalidates any in-flight
// cursor operation and re-fetches page 1 under the new filter.
watch(() => route.query.filter, () => {
  // Route-identity guard: fires while navigating AWAY too (before
  // unmount) — ignore query changes that belong to another route.
  if (route.name !== 'budgets') return
  selected.value = new Set()
  if (!isDetail.value) void applyListParams()
})

function toggleSelect(ledgerId: string) {
  if (!resultsMatchAppliedFilters.value) return
  const next = new Set(selected.value)
  if (next.has(ledgerId)) next.delete(ledgerId)
  else next.add(ledgerId)
  selected.value = next
}
function toggleSelectAll() {
  if (!resultsMatchAppliedFilters.value) return
  if (selectedVisibleAll.value) {
    selected.value = new Set()
  } else {
    selected.value = new Set(sortedBudgets.value.map(b => b.ledger_id))
  }
}
const selectedVisibleAll = computed(() =>
  resultsMatchAppliedFilters.value &&
  sortedBudgets.value.length > 0 &&
  sortedBudgets.value.every(b => selected.value.has(b.ledger_id)),
)
const selectedVisibleCount = computed(() =>
  resultsMatchAppliedFilters.value
    ? sortedBudgets.value.filter(b => selected.value.has(b.ledger_id)).length
    : 0,
)

// Bulk freeze / unfreeze state machine. Same shape as TenantsView's
// bulkAction/bulkProgress/bulkRunning.
const bulkStatusAction = ref<'freeze' | 'unfreeze' | null>(null)
const bulkStatusProgress = ref({ done: 0, total: 0, failed: 0 })
const bulkStatusRunning = ref(false)
let bulkStatusAbort: AbortController | null = null

function openBulkStatus(action: 'freeze' | 'unfreeze') {
  if (!resultsMatchAppliedFilters.value) return
  bulkStatusAction.value = action
}

watch(resultsMatchAppliedFilters, (matches) => {
  if (matches) return
  selected.value = new Set()
  if (!bulkStatusRunning.value) bulkStatusAction.value = null
})

// Filter the selection to rows whose current status allows the transition
// BEFORE arming the confirm dialog. Freeze needs ACTIVE, unfreeze needs
// FROZEN. Anything else (already in the target state, or CLOSED terminal)
// is skipped — avoids noisy 409s and keeps the progress count honest.
// Used by the confirm dialog's count AND by executeBulkStatus.
function bulkStatusTargets(): BudgetLedger[] {
  if (!bulkStatusAction.value) return []
  const required = bulkStatusAction.value === 'freeze' ? 'ACTIVE' : 'FROZEN'
  return budgets.value.filter(b =>
    selected.value.has(b.ledger_id) && b.status === required,
  )
}

async function executeBulkStatus() {
  if (!bulkStatusAction.value || bulkStatusRunning.value) return
  if (!resultsMatchAppliedFilters.value) {
    bulkStatusAction.value = null
    return
  }
  const action = bulkStatusAction.value
  const targets = bulkStatusTargets()
  bulkStatusProgress.value = { done: 0, total: targets.length, failed: 0 }
  bulkStatusRunning.value = true
  bulkStatusAbort = new AbortController()
  // Capture settled-successful indices for synthesizeRowSelectBulkResult —
  // rateLimitedBatch only tracks failures natively.
  const settledSucceeded: number[] = []
  const result = await rateLimitedBatch(
    targets,
    async (b, i) => {
      if (action === 'freeze') {
        await freezeBudget(b.scope, b.unit, 'Frozen via admin dashboard (bulk)')
      } else {
        await unfreezeBudget(b.scope, b.unit, 'Unfrozen via admin dashboard (bulk)')
      }
      settledSucceeded.push(i)
    },
    {
      signal: bulkStatusAbort.signal,
      onProgress: (done, total, failed) => { bulkStatusProgress.value = { done, total, failed } },
    },
  )
  bulkStatusRunning.value = false
  bulkStatusAbort = null
  const succeeded = result.done - result.failed
  const verb = action === 'freeze' ? 'frozen' : 'unfrozen'
  const summary = `${succeeded}/${bulkStatusProgress.value.total} budgets ${verb}`
  if (result.failed > 0) {
    toast.error(`${summary}, ${result.failed} failed — see details`)
  } else if (result.cancelled) {
    toast.success(`${summary} (cancelled by user)`)
  } else {
    toast.success(summary)
  }
  bulkStatusAction.value = null
  selected.value = new Set()
  if (result.failed > 0 || result.cancelled) {
    // Row-select budgets can span multiple tenants (over_limit / has_debt
    // cross-tenant listings), so each row's id is ledger_id and the
    // dialog's "View budget" triage link uses search by scope — supply
    // a per-row label map keyed by ledger_id. Set tenantId only when
    // the selection came from a tenant-scoped list; otherwise the
    // dialog suppresses triage links (showTriageLinks requires tenantId).
    const labels: Record<string, string> = {}
    for (const b of targets) labels[b.ledger_id] = `${b.scope} (${b.unit})`
    const singleTenant = new Set(targets.map(t => t.tenant_id)).size === 1
      ? targets[0]?.tenant_id ?? ''
      : ''
    bulkResult.value = {
      actionVerb: action === 'freeze' ? 'Freeze' : 'Unfreeze',
      response: synthesizeRowSelectBulkResult({
        targets,
        result,
        succeededIndices: settledSucceeded,
        idOf: b => b.ledger_id,
      }),
      labelById: labels,
      tenantId: singleTenant,
    }
  }
  await refreshList()
}

function cancelBulkStatus() {
  if (bulkStatusRunning.value) {
    bulkStatusAbort?.abort()
  } else {
    bulkStatusAction.value = null
  }
}

watch(selectedTenant, () => {
  if (!isCrossTenantFilter.value && !isDetail.value) void applyListParams()
})
// Vue Router supersedes the previous navigation when a new one starts.
let pendingSelfWrite: { signature: string } | undefined
function querySignature(q: Record<string, LocationQueryValue | LocationQueryValue[] | undefined>): string {
  return JSON.stringify(Object.keys(q).filter(k => q[k] !== undefined).sort().map(k => [k, q[k]]))
}
watch(() => route.query, (q, previousQuery) => {
  // BulkActionResultDialog's View-budget link and the Overview
  // utilization donut's drill-down both navigate to the same /budgets
  // route with different query params — Vue Router keeps the component
  // mounted, so the setup-time hydration above doesn't re-run. Sync
  // the refs explicitly when URL-driven filters change.
  // Route-identity guard: fires while navigating AWAY too (before
  // unmount), and a destination route can carry same-named params
  // (e.g. /reservations?tenant_id=beta) — ignore query changes that
  // belong to another route.
  if (route.name !== 'budgets') return
  const wasDetail = !!previousQuery?.scope && !!previousQuery?.unit
  const nextTenant = stringParam(q.tenant_id)
  if (nextTenant !== selectedTenant.value) selectedTenant.value = nextTenant
  // ?status is hydrated at setup and written back below, so it must be
  // re-synced here too — otherwise the URL and the dropdown drift apart
  // (a stale ?status=FROZEN surviving in a shared link after the
  // operator switched the dropdown back to "All").
  const nextStatus = stringParam(q.status)
  if (nextStatus !== filterStatus.value) filterStatus.value = nextStatus
  // The write-back below stamps the DEBOUNCED text/number values into
  // the URL, so on its echo the live ref may already be ahead (operator
  // still typing) and must not be clobbered. An echo is recognised by
  // the exact query this view wrote — NOT by "URL equals the debounced
  // value", which also holds for a genuine navigation (typing on
  // /budgets?tenant_id=acme then going to bare /budgets within the
  // debounce window: both have an empty search). A genuine navigation
  // is URL-authoritative: it resets pending input, which also cancels
  // the pending debounce so the old text is never written into the
  // destination URL.
  const isOwnEcho = pendingSelfWrite?.signature === querySignature(q)
  pendingSelfWrite = undefined
  if (!isOwnEcho) {
    const nextSearch = stringParam(q.search)
    if (nextSearch !== search.value.trim()) search.value = nextSearch
    const nextUtilMin = parseUtilPct(q.utilization_min)
    if (nextUtilMin !== parseUtilPct(filterUtilMin.value)) filterUtilMin.value = nextUtilMin
    const nextUtilMax = parseUtilPct(q.utilization_max)
    if (nextUtilMax !== parseUtilPct(filterUtilMax.value)) filterUtilMax.value = nextUtilMax
  }
  if (isDetail.value) {
    cancelBudgetExport()
    invalidateList()
    void loadDetail()
  } else {
    // A detail request may still be resolving while Back removes scope/unit.
    // Invalidate it before loading the list so its late error/result cannot
    // leak into the list shell after navigation.
    invalidateDetail()
    const paramsChanged = JSON.stringify(buildListParams()) !== JSON.stringify(appliedListParams.value)
    if (wasDetail) void loadListMode(paramsChanged)
    else if (paramsChanged) void applyListParams()
  }
})

// Filter → URL write-back for the filters the route.query watcher above
// treats as URL-authoritative (tenant, status, search, utilization
// range). Unit and scope prefix are not URL-backed: they live in refs
// only, which survive the in-view detail round trip but not a reload.
// Pre-fix they were hydrated FROM the URL but never written TO it, so a
// drill into a budget and Back reset them to the bare URL's empty
// values (while status / unit / scope-prefix, which the watcher doesn't
// touch, survived) and filtered views weren't shareable. `replace`, not
// push — filter fiddling shouldn't add history entries. Loop-safe: the
// watcher only assigns refs that differ from the URL, and recognises
// this function's own writes while the replacement is pending.
function utilQueryValue(v: number | string): string | undefined {
  const pct = parseUtilPct(v)
  return pct === '' ? undefined : String(pct)
}
async function syncFiltersToUrl() {
  if (route.name !== 'budgets' || isDetail.value) return
  const desired = {
    tenant_id: selectedTenant.value || undefined,
    status: filterStatus.value || undefined,
    search: debouncedSearch.value.trim() || undefined,
    utilization_min: utilQueryValue(debouncedFilterUtilMin.value),
    utilization_max: utilQueryValue(debouncedFilterUtilMax.value),
  }
  const unchanged = (Object.keys(desired) as Array<keyof typeof desired>)
    .every(k => (stringParam(route.query[k]) || undefined) === desired[k])
  if (unchanged) return
  const next = { ...route.query, ...desired }
  const write = { signature: querySignature(next) }
  pendingSelfWrite = write
  try {
    await router.replace({ query: next })
  } catch (cause) {
    toast.error(`Could not update the budget URL: ${toMessage(cause)}`)
  } finally {
    // Cancelled, duplicated and redirected writes may never echo. An
    // older completion must also leave a newer pending write intact.
    if (pendingSelfWrite === write) pendingSelfWrite = undefined
  }
}
watch([selectedTenant, filterStatus, debouncedSearch, debouncedFilterUtilMin, debouncedFilterUtilMax], syncFiltersToUrl)

// List-mode query carried through the detail drill-in and restored by
// the in-page Back arrow, so a round trip lands on the same filtered
// list (browser Back already does, via the write-back above).
const listQuery = computed(() => {
  const rest = { ...route.query }
  delete rest.scope
  delete rest.unit
  return rest
})

// V5 debounce auto-apply on text/numeric filter changes. All three
// now push their values to the server (scope_prefix, utilization_min,
// utilization_max) so the watcher advances the applied tuple and the new
// server-filtered page-1 replaces the current list.
watch(debouncedFilterScope, () => { if (!isDetail.value) void applyListParams() })
watch(debouncedFilterUtilMin, () => { if (!isDetail.value) void applyListParams() })
watch(debouncedFilterUtilMax, () => { if (!isDetail.value) void applyListParams() })
watch(debouncedSearch, () => { if (!isDetail.value) void applyListParams() })

// Export — list-mode only (detail mode is a single scope + event
// timeline, no list to export). The server exposes cursor-paginated
// cross-tenant list with the same filter set, so the composable can
// walk the full result honestly in every mode.
let exportFilterSnapshot: AppliedQuerySnapshot | null = null

const {
  showExportConfirm,
  exporting,
  exportFetched,
  exportError,
  exportCancellable,
  maxRows: EXPORT_MAX_ROWS,
  confirmExport: openExportConfirm,
  cancelExport: closeExportConfirm,
  cancelRunningExport,
  executeExport: runExport,
} = useListExport<BudgetLedger>({
  itemNoun: 'budget',
  filenameStem: 'budgets',
  currentItems: sortedBudgets,
  hasMore,
  nextCursor,
  fetchPage: async (cursor, signal) => {
    const snapshot = exportFilterSnapshot
    if (!snapshot || !ownsListQuery(snapshot)) {
      throw new Error('Export cancelled because the applied budget filters changed.')
    }
    return fetchListPage(snapshot, cursor, signal)
  },
  // Server-side params cover the explicit filters; terminal visibility is
  // a local presentation rule and must be applied to every cursor page.
  filterFn: b => showTerminal.value || !isTerminalBudget(b),
  columns: [
    { header: 'tenant_id',             value: b => b.tenant_id ?? '' },
    { header: 'scope',                 value: b => b.scope },
    { header: 'unit',                  value: b => b.unit },
    { header: 'status',                value: b => b.status },
    { header: 'allocated_amount',      value: b => b.allocated.amount },
    { header: 'remaining_amount',      value: b => b.remaining.amount },
    { header: 'spent_amount',          value: b => b.spent?.amount ?? 0 },
    { header: 'debt_amount',           value: b => b.debt?.amount ?? 0 },
    { header: 'is_over_limit',         value: b => String(!!b.is_over_limit) },
    { header: 'commit_overage_policy', value: b => b.commit_overage_policy ?? '' },
    { header: 'created_at',            value: b => b.created_at ?? '' },
  ],
})

const canExport = computed(() => (
  !isDetail.value &&
  !listLoading.value &&
  resultsMatchAppliedFilters.value &&
  sortedBudgets.value.length > 0
))

function confirmExport(format: 'csv' | 'json') {
  if (!canExport.value) return
  exportFilterSnapshot = snapshotListQuery()
  openExportConfirm(format)
}

function cancelExport() {
  closeExportConfirm()
  exportFilterSnapshot = null
}

async function executeExport() {
  const snapshot = exportFilterSnapshot
  if (!canExport.value || !snapshot || !ownsListQuery(snapshot)) {
    cancelExport()
    return
  }
  try {
    await runExport()
  } finally {
    exportFilterSnapshot = null
  }
}

function cancelBudgetExport() {
  cancelRunningExport()
  closeExportConfirm()
  exportFilterSnapshot = null
}

watch(exportError, (v) => {
  if (v && !isDetail.value) reportError(v)
})

// V1 virtualization — list mode only (not the detail card, which
// embeds EventTimeline and is naturally bounded by its 20-row page).
const scrollEl = ref<HTMLElement | null>(null)
// 56px — UtilizationBar is ~32px tall (label + bar + gap); with
// table-cell py-3 padding a single row fits comfortably. Too much
// lower and the bar clips at zoom levels above 100%.
const ROW_HEIGHT_ESTIMATE = 56
const virtualizer = useVirtualizer(computed(() => ({
  count: sortedBudgets.value.length,
  getScrollElement: () => scrollEl.value,
  estimateSize: () => ROW_HEIGHT_ESTIMATE,
  overscan: 8,
})))
const virtualRows = computed(() => virtualizer.value.getVirtualItems())
const totalHeight = computed(() => virtualizer.value.getTotalSize())

// 7 columns when canManage, 6 without.
// Column widths tuned against real data:
// - Scope: 2fr (the most variable width — tenant/...)
// - Unit: 130px fixed. 80 was overlapping USD_MICROCENTS (12 chars + padding).
// - Status / Overage: fixed widths large enough for the longest enum
//   label ("PAYG_NO_CREDIT" for commit_overage_policy).
// - Utilization: 1fr (not 2fr — on wide viewports 2fr was making
//   the bar stretch ugly past what's useful).
// - Debt: right-aligned tabular numbers, 140px fits 6 digits with
//   thousands separators plus sign.
// - Action: 96px fits "Freeze" / "Unfreeze" at text-xs.
// +Tenant column (minmax(140px,1fr)) as leftmost — cross-tenant
// mode is now first-class; operators triaging "over_limit across the
// fleet" need per-row tenant context to act.
const gridTemplate = computed(() =>
  canManage.value
    ? '40px minmax(140px,1fr) minmax(220px,2fr) 130px 110px 150px minmax(180px,1fr) 140px 96px'
    : 'minmax(140px,1fr) minmax(220px,2fr) 130px 110px 150px minmax(180px,1fr) 140px',
)

// Display-side tenant resolver. Prefers the wire-level tenant_id (new in
// v0.1.25.23), falls back to parsing the scope string for pre-upgrade
// servers or legacy ledgers. tenantFromScope returns '' on malformed
// scopes — the row shows an em-dash placeholder in that case.
function rowTenantId(b: BudgetLedger): string {
  return b.tenant_id || tenantFromScope(b.scope) || ''
}
</script>

<template>
  <!-- Phase 5 (table-layout unification): flex-fill root. Dual-mode:
       detail branch lays out as natural block flow (cards stack),
       list branch uses its own flex-col wrapper to flex-fill the
       virtualized table. -->
  <div class="h-full flex flex-col min-h-0">
    <PageHeader
      :title="pageTitle"
      :subtitle="isDetail && detail ? `${detail.scope} · ${detail.unit}` : undefined"
      item-noun="budget"
      :loaded="!isDetail && resultsMatchAppliedFilters ? sortedBudgets.length : undefined"
      :has-more="!isDetail ? hasMore : undefined"
      :loading="isLoading || listLoading"
      :last-updated-at="lastSuccessAt"
      @refresh="refresh"
    >
      <template #back>
        <button v-if="isDetail" @click="router.push({ name: 'budgets', query: listQuery })" aria-label="Back to budgets" class="muted hover:text-gray-700 cursor-pointer">
          <BackArrowIcon class="w-5 h-5" />
        </button>
      </template>
      <template v-if="!isDetail" #actions>
        <button @click="confirmExport('csv')" :disabled="!canExport" class="inline-flex items-center gap-1 muted-sm hover:text-gray-700 cursor-pointer px-2 py-1 rounded hover:bg-gray-100 disabled:opacity-50 disabled:cursor-not-allowed">
          <DownloadIcon class="w-3.5 h-3.5" />
          Export CSV
        </button>
        <button @click="confirmExport('json')" :disabled="!canExport" class="inline-flex items-center gap-1 muted-sm hover:text-gray-700 cursor-pointer px-2 py-1 rounded hover:bg-gray-100 disabled:opacity-50 disabled:cursor-not-allowed">
          <DownloadIcon class="w-3.5 h-3.5" />
          Export JSON
        </button>
      </template>
    </PageHeader>

    <InlineErrorBanner v-if="error" :message="error" @dismiss="dismissError" />
    <!-- M6: tenant-list fetch failure promoted to a top-banner so
         operators notice it. Pre-fix it lived as tiny red text inside
         the filter strip below the dropdown, easy to miss while
         focusing on the main table — a dropdown stuck on "All tenants"
         with no filtering options looked like the server just had one
         tenant, not like something had failed. -->
    <InlineErrorBanner v-if="!isDetail && tenantsError" :message="tenantsError" @dismiss="dismissTenantsError" />


    <!-- Detail mode -->
    <template v-if="isDetail && detail">
      <BudgetDetailPanel
        :budget="detail"
        :events="detailEvents"
        :can-manage="canManage"
        :funding-refreshing="fundRefreshing"
        :events-has-more="detailEventsHasMore"
        :events-loading-more="detailEventsLoadingMore"
        :events-cursor="detailEventsCursor"
        @fund="openFund(detail)"
        @edit="openEditBudget"
        @freeze="requestFreeze(detail.scope, detail.unit, 'freeze')"
        @unfreeze="requestFreeze(detail.scope, detail.unit, 'unfreeze')"
        @load-more-events="loadMoreDetailEvents"
      />
    </template>

    <!-- Detail lookup in flight — the URL says detail mode but the
         ledger hasn't resolved yet. Render a skeleton (mirrors
         TenantDetailView's initial-loading state) instead of falling
         through to the full list UI, which flashed the filter bar +
         "No budgets found" for a beat before the detail card mounted. -->
    <LoadingSkeleton
      v-else-if="isDetail && !error"
      data-testid="budget-detail-loading"
    />

    <!-- Keep detail failures in the detail shell. Falling through to the
         list made the Budget Detail header sit above unrelated filters and
         rows, which looked like a successful navigation to the wrong page. -->
    <div v-else-if="isDetail" class="card p-6" data-testid="budget-detail-error-state">
      <EmptyState
        message="Budget details unavailable"
        hint="Use Back to budgets to choose another ledger, or retry with the page refresh control."
      />
    </div>

    <!-- List mode. Wrap the list-mode subtree in its own flex-col so
         the virtualized table below can flex-fill without polluting
         the detail-mode (natural block flow) layout. -->
    <div v-else class="flex flex-col flex-1 min-h-0">
      <!-- Active filter banner -->
      <div v-if="isCrossTenantFilter" class="flex items-center gap-2 mb-4 px-4 py-2.5 bg-blue-50 border border-blue-200 rounded-lg text-sm text-blue-800">
        <span>Showing {{ activeFilter === 'over_limit' ? 'over-limit' : 'budgets with debt' }} across all tenants</span>
        <button @click="clearFilter" class="ml-auto text-xs text-blue-600 hover:underline cursor-pointer">Clear filter</button>
      </div>

      <!-- P1-M5: surfaces "all tenants" scope when no tenant is selected
           and no cross-tenant filter is active. Prevents the soft
           failure mode where an operator thinks they're looking at one
           tenant's budgets but is actually seeing every tenant's —
           per-row actions still auto-scope by budget, but bulk actions
           are gated on tenant_id so this banner also explains why bulk
           is disabled in this state. -->
      <div
        v-if="!isCrossTenantFilter && !selectedTenant && !isDetail"
        class="flex items-center gap-2 mb-4 px-4 py-2 bg-gray-50 border border-gray-200 rounded-lg text-xs text-gray-600 dark:bg-gray-900 dark:border-gray-800 dark:text-gray-300"
        data-testid="budgets-all-tenants-scope"
      >
        <span>Viewing budgets across all tenants. Pick a tenant to enable bulk actions.</span>
      </div>

      <div v-if="!isCrossTenantFilter" class="card p-4 mb-4">
        <div class="flex gap-3 flex-wrap items-end">
          <div>
            <label for="budget-tenant" class="form-label">Tenant</label>
            <select id="budget-tenant" v-model="selectedTenant" @change="applyListParams()" class="form-select">
              <option value="">All tenants</option>
              <option v-for="t in tenants" :key="t.tenant_id" :value="t.tenant_id">{{ t.name || t.tenant_id }}</option>
            </select>
            <!-- tenantsError surfaces in the top banner (M6). -->

          </div>
          <div>
            <label for="budget-status" class="form-label">Status</label>
            <select id="budget-status" v-model="filterStatus" @change="applyListParams()" class="form-select">
              <option value="">All</option>
              <option>ACTIVE</option><option>FROZEN</option><option>CLOSED</option>
            </select>
          </div>
          <div>
            <label for="budget-unit" class="form-label">Unit</label>
            <select id="budget-unit" v-model="filterUnit" @change="applyListParams()" class="form-select">
              <option value="">All</option>
              <option>USD_MICROCENTS</option><option>TOKENS</option><option>CREDITS</option><option>RISK_POINTS</option>
            </select>
          </div>
          <div>
            <label for="budget-scope" class="form-label">Scope prefix <span class="font-normal muted-sm">(whole segments)</span></label>
            <!-- Admin 0.1.25.60+: scope_prefix matches whole path segments
                 (the scope itself and its descendants), so a half-typed
                 segment such as `tenant:ac` doesn't match `tenant:acme`.
                 Partial names belong in Search (substring match). -->
            <input id="budget-scope" v-model="filterScope" placeholder="tenant:acme/workspace:eng" :title="SCOPE_PREFIX_HINT" aria-describedby="budget-scope-hint" class="border border-gray-300 rounded px-2 py-1.5 text-sm" />
            <span id="budget-scope-hint" class="sr-only">{{ SCOPE_PREFIX_HINT }}</span>
          </div>
          <div>
            <label for="budget-search" class="form-label">Search</label>
            <input id="budget-search" v-model="search" type="search" placeholder="tenant_id or scope" class="border border-gray-300 rounded px-2 py-1.5 text-sm" aria-label="Search by tenant_id or scope substring" />
          </div>
          <!-- v0.1.25.21 (#9): utilization range. Pure client-side
               filter on the loaded result set; doesn't refetch. -->
          <div>
            <label for="budget-util-min" class="form-label">Utilization %</label>
            <div class="flex items-center gap-1">
              <input id="budget-util-min" v-model="filterUtilMin" type="number" min="0" max="100" placeholder="min" class="border border-gray-300 rounded px-2 py-1.5 text-sm w-16" aria-label="Minimum utilization percent" />
              <span class="muted-sm">to</span>
              <input id="budget-util-max" v-model="filterUtilMax" type="number" min="0" max="100" placeholder="max" class="border border-gray-300 rounded px-2 py-1.5 text-sm w-16" aria-label="Maximum utilization percent" />
            </div>
          </div>
          <!-- v0.1.25.46: terminal-row toggle. CLOSED budgets are hidden
               by default so a freshly-closed ledger doesn't pin to the top
               of the utilization-desc list. Explicit status=CLOSED filter
               auto-shows them. -->
          <div>
            <label class="form-label opacity-0" aria-hidden="true">spacer</label>
            <label class="text-sm flex items-center gap-1.5 text-gray-700 dark:text-gray-200 whitespace-nowrap py-1.5">
              <input v-model="includeTerminal" type="checkbox" :aria-label="`Show ${terminalVerb} budgets`" />
              Show {{ terminalVerb }}<span v-if="hiddenTerminalCount > 0 && !includeTerminal" class="muted-sm">&nbsp;({{ hiddenTerminalCount }})</span>
            </label>
          </div>
          <div v-if="isLoading || listLoading" class="flex items-center">
            <Spinner class="w-4 h-4 muted" />
          </div>
          <!-- Filter-apply bulk action. BudgetBulkFilter.tenant_id is
               required by spec, so the button is disabled until an
               operator has selected a tenant; the tooltip explains why.
               Placed at the end of the filter row so operators move
               left-to-right through filter fields and land on the
               action. Styled as a secondary button, not inline with the
               filters, so it reads as "act on the current filter" rather
               than as another filter field. -->
          <div
            v-if="canManage"
            role="group"
            aria-label="Apply action to all budgets matching the current filter"
            class="inline-flex items-center gap-2 flex-wrap self-end"
          >
            <div class="w-px h-5 bg-gray-200 dark:bg-gray-700" aria-hidden="true"></div>
            <button
              @click="openFilterBulkSetup"
              :disabled="!canBulkAct || filterBulkRunning"
              :title="filterBulkButtonTitle"
              class="text-xs text-gray-800 dark:text-gray-200 hover:text-gray-900 dark:hover:text-white border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-800 rounded px-2.5 py-1.5 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed whitespace-nowrap"
            >{{ filterBulkButtonLabel }}</button>
          </div>
        </div>
      </div>

      <!-- V1 virtualized list-mode grid. Detail mode is above inside
           the v-if="isDetail" branch and stays as-is (bounded by
           the 20-row detail-event page, no scale concern).
           text-sm on the container: the original <table class="text-sm">
           made every cell inherit 14px. Without that on the grid
           wrapper, cells with no explicit size class (e.g. Unit)
           fall back to the document default 16px, break their grid
           column width, and overflow into neighbors. -->
      <div
        class="bg-white rounded-lg shadow overflow-x-auto overflow-y-hidden text-sm flex-1 min-h-0 flex flex-col"
        role="table"
        :aria-rowcount="sortedBudgets.length + 1"
        :aria-colcount="canManage ? 9 : 7"
      >
        <div
          :style="{ minWidth: canManage ? '1210px' : '1070px' }"
          class="wide-table-canvas flex flex-col flex-1 min-h-0"
        >
        <div role="rowgroup" class="table-header border-b border-gray-200 sticky top-0 z-10">
          <div role="row" class="grid text-xs font-bold uppercase tracking-wider" :style="{ gridTemplateColumns: gridTemplate }">
            <div v-if="canManage" role="columnheader" class="table-cell">
              <input type="checkbox" :checked="selectedVisibleAll" :disabled="!resultsMatchAppliedFilters" @change="toggleSelectAll" aria-label="Select all visible budgets" />
            </div>
            <SortHeader as="div" label="Tenant" column="tenant_id" :active-column="sortKey" :direction="sortDir" @sort="toggle" />
            <SortHeader as="div" label="Scope" column="scope" :active-column="sortKey" :direction="sortDir" @sort="toggle" />
            <SortHeader as="div" label="Unit" column="unit" :active-column="sortKey" :direction="sortDir" @sort="toggle" />
            <SortHeader as="div" label="Status" column="status" :active-column="sortKey" :direction="sortDir" @sort="toggle" />
            <SortHeader as="div" label="Overage" column="commit_overage_policy" :active-column="sortKey" :direction="sortDir" @sort="toggle" />
            <SortHeader as="div" label="Utilization" column="utilization" :active-column="sortKey" :direction="sortDir" @sort="toggle" />
            <SortHeader as="div" label="Debt" column="debt" :active-column="sortKey" :direction="sortDir" @sort="toggle" align="right" />
            <div v-if="canManage" role="columnheader" class="table-cell" data-column="action"></div>
          </div>
        </div>

        <div
          v-if="sortedBudgets.length > 0"
          ref="scrollEl"
          role="rowgroup"
          class="flex-1 overflow-y-auto overflow-x-hidden min-h-[240px]"
        >
          <div role="presentation" :style="{ height: totalHeight + 'px', position: 'relative' }">
            <div
              v-for="v in virtualRows"
              :key="sortedBudgets[v.index].ledger_id"
              role="row"
              :aria-rowindex="v.index + 2"
              class="grid table-row-hover border-b border-gray-100 absolute left-0 right-0 items-center"
              :style="{ gridTemplateColumns: gridTemplate, transform: `translateY(${v.start}px)`, height: ROW_HEIGHT_ESTIMATE + 'px' }"
            >
              <div v-if="canManage" role="cell" class="table-cell">
                <input
                  type="checkbox"
                  :checked="selected.has(sortedBudgets[v.index].ledger_id)"
                  :disabled="!resultsMatchAppliedFilters"
                  @change="toggleSelect(sortedBudgets[v.index].ledger_id)"
                  :aria-label="`Select budget ${sortedBudgets[v.index].scope}`"
                />
              </div>
              <div role="cell" class="table-cell min-w-0">
                <TenantLink v-if="rowTenantId(sortedBudgets[v.index])" :tenant-id="rowTenantId(sortedBudgets[v.index])" />
                <span v-else class="muted-sm">—</span>
              </div>
              <div role="cell" class="table-cell min-w-0">
                <router-link :to="{ name: 'budgets', query: { ...listQuery, scope: sortedBudgets[v.index].scope, unit: sortedBudgets[v.index].unit } }" class="text-blue-600 hover:underline font-mono text-xs truncate inline-block max-w-full align-middle">{{ sortedBudgets[v.index].scope }}</router-link>
                <span v-if="sortedBudgets[v.index].is_over_limit" class="ml-1.5 bg-red-100 text-red-700 px-1 py-0.5 rounded text-xs font-medium">OVER</span>
              </div>
              <div role="cell" class="table-cell font-mono text-xs muted">{{ sortedBudgets[v.index].unit }}</div>
              <div role="cell" class="table-cell"><StatusBadge :status="sortedBudgets[v.index].status" /></div>
              <div
                role="cell"
                class="table-cell font-mono text-xs"
                :class="sortedBudgets[v.index].commit_overage_policy ? 'text-gray-700' : 'text-gray-500'"
                :title="sortedBudgets[v.index].commit_overage_policy ? 'Budget-level override' : 'Inherited from tenant'"
              >{{ sortedBudgets[v.index].commit_overage_policy || 'Inherit' }}</div>
              <div role="cell" class="table-cell">
                <UtilizationBar :remaining="sortedBudgets[v.index].remaining.amount" :allocated="sortedBudgets[v.index].allocated.amount" />
              </div>
              <div role="cell" class="table-cell text-right tabular-nums" :class="(sortedBudgets[v.index].debt?.amount ?? 0) > 0 ? 'text-red-600 font-medium' : 'muted'">{{ (sortedBudgets[v.index].debt?.amount ?? 0).toLocaleString() }}</div>
              <div v-if="canManage" role="cell" class="table-cell">
                <!-- Activity + Copy scope are always shown so even
                     CLOSED budgets (which gate every other action off)
                     still expose a read-only kebab. The audit filter is
                     exact-match on resource_id and the server keys budget
                     entries two ways: ledger_id for create / update /
                     freeze / unfreeze, `scope:UNIT` for funding. Hence
                     two links (a scope-only id matched nothing). -->
                <RowActionsMenu
                  :aria-label="`Actions for budget ${sortedBudgets[v.index].scope}`"
                  :items="[
                    { label: 'Activity', to: { name: 'audit', query: { resource_type: 'budget', resource_id: sortedBudgets[v.index].ledger_id } } },
                    { label: 'Funding activity', to: { name: 'audit', query: { resource_type: 'budget', resource_id: `${sortedBudgets[v.index].scope}:${sortedBudgets[v.index].unit}` } } },
                    { label: 'Copy scope', onClick: () => copyScope(sortedBudgets[v.index].scope) },
                    { label: 'Copy as JSON', onClick: () => copyBudgetJson(sortedBudgets[v.index]) },
                    {
                      label: fundRefreshing ? 'Funding updated — refreshing…' : 'Fund',
                      onClick: () => openFund(sortedBudgets[v.index]),
                      disabled: fundRefreshing,
                      disabledReason: fundRefreshing ? 'Budget updated; loading the latest data before another funding action.' : undefined,
                      hidden: sortedBudgets[v.index].status !== 'ACTIVE',
                    },
                    { label: 'Unfreeze', onClick: () => requestFreeze(sortedBudgets[v.index].scope, sortedBudgets[v.index].unit, 'unfreeze'), hidden: sortedBudgets[v.index].status !== 'FROZEN' },
                    { separator: true },
                    { label: 'Freeze', onClick: () => requestFreeze(sortedBudgets[v.index].scope, sortedBudgets[v.index].unit, 'freeze'), danger: true, hidden: sortedBudgets[v.index].status !== 'ACTIVE' },
                  ]"
                />
              </div>
            </div>
          </div>
        </div>
        </div>

        <!-- P1-H3: cold-load skeleton. -->
        <div v-if="sortedBudgets.length === 0 && !initialLoadDone && !error" class="responsive-table-state px-4 py-6">
          <LoadingSkeleton />
        </div>
        <div v-else-if="sortedBudgets.length === 0" class="responsive-table-state">
          <EmptyState message="No budgets found" :hint="emptyHint" />
        </div>
      </div>

      <!-- Load-more footer lives outside the virtualized scroll container
           — same pattern as TenantsView / WebhooksView. -->
      <div v-if="hasMore || loadingMore" class="mt-3 flex justify-end">
        <button @click="loadMore" :disabled="loadingMore" class="text-xs px-3 py-1.5 rounded border border-gray-300 hover:bg-gray-50 disabled:opacity-50 cursor-pointer">
          {{ loadingMore ? 'Loading...' : 'Load more' }}
        </button>
      </div>
    </div>

    <!-- Row-select bulk toolbar (v0.1.25.36). Floating, teleported to
         body so it stays pinned to the viewport while the virtualized
         table scrolls. Mirrors TenantsView / WebhooksView pattern:
         pill-shaped, top-center, visible only when selectedVisibleCount
         > 0, Transition on mount/unmount. Actions are Freeze / Unfreeze
         via rateLimitedBatch over per-row endpoints (no server-side
         BUDGET_BULK_ACTIONS entry for these verbs in spec v0.1.25.26). -->
    <Teleport to="body">
      <Transition
        enter-active-class="transition duration-200 ease-out"
        enter-from-class="opacity-0 -translate-y-4"
        enter-to-class="opacity-100 translate-y-0"
        leave-active-class="transition duration-150 ease-in"
        leave-from-class="opacity-100 translate-y-0"
        leave-to-class="opacity-0 -translate-y-4"
      >
        <div
          v-if="canManage && resultsMatchAppliedFilters && selectedVisibleCount > 0"
          role="toolbar"
          aria-label="Bulk budget actions"
          class="fixed top-4 left-1/2 -translate-x-1/2 z-50 bg-white dark:bg-gray-900 dark:border dark:border-gray-700 border-2 border-blue-400 shadow-2xl rounded-lg px-4 py-2.5 flex flex-wrap items-center justify-center gap-x-3 gap-y-2 max-w-[90vw]"
        >
          <span class="text-sm font-semibold text-blue-900 dark:text-blue-300 tabular-nums">{{ selectedVisibleCount }} selected</span>
          <div class="hidden sm:block w-px h-5 bg-gray-200 dark:bg-gray-700" aria-hidden="true"></div>
          <button @click="openBulkStatus('freeze')" class="text-xs text-red-700 hover:text-red-900 border border-red-300 bg-white rounded px-2.5 py-1 cursor-pointer">Freeze</button>
          <button @click="openBulkStatus('unfreeze')" class="text-xs text-green-700 hover:text-green-900 border border-green-300 bg-white rounded px-2.5 py-1 cursor-pointer">Unfreeze</button>
          <button
            @click="selected = new Set()"
            aria-label="Clear selection"
            class="muted hover:text-gray-700 cursor-pointer p-1 rounded hover:bg-gray-100 dark:hover:bg-gray-800"
          >
            <CloseIcon class="w-4 h-4" />
          </button>
        </div>
      </Transition>
    </Teleport>

    <!-- Bulk freeze/unfreeze confirm. Reuses the pattern from
         TenantsView's bulkAction ConfirmAction: during execution the
         message slot shows live progress (done/total/failed), cancel
         mid-run aborts at the next rateLimitedBatch iteration
         boundary. Targets are filtered to the eligible status before
         the count is shown so operators see the real row count that
         will be acted on. -->
    <ConfirmAction
      v-if="bulkStatusAction"
      :title="bulkStatusAction === 'freeze'
        ? `Freeze ${bulkStatusRunning ? bulkStatusProgress.total : bulkStatusTargets().length} budgets?`
        : `Unfreeze ${bulkStatusRunning ? bulkStatusProgress.total : bulkStatusTargets().length} budgets?`"
      :message="bulkStatusRunning
        ? `Working… ${bulkStatusProgress.done}/${bulkStatusProgress.total} processed${bulkStatusProgress.failed ? ` (${bulkStatusProgress.failed} failed)` : ''}.`
        : bulkStatusAction === 'freeze'
          ? `This will block all reservations, commits, and fund operations against each selected ACTIVE budget. Already-FROZEN and CLOSED budgets in the selection will be skipped. Reversible by unfreezing.`
          : `This will re-enable reservations, commits, and fund operations against each selected FROZEN budget. Already-ACTIVE and CLOSED budgets in the selection will be skipped.`"
      :confirm-label="bulkStatusRunning ? 'Working…' : bulkStatusAction === 'freeze' ? 'Freeze all' : 'Unfreeze all'"
      :danger="bulkStatusAction === 'freeze'"
      :loading="bulkStatusRunning"
      cancellable-while-loading
      @confirm="executeBulkStatus"
      @cancel="cancelBulkStatus"
    />

    <ConfirmAction
      v-if="pendingAction"
      :title="pendingAction.action === 'freeze' ? 'Freeze this budget?' : 'Unfreeze this budget?'"
      :message="pendingAction.action === 'freeze'
        ? `Freezing will immediately block all reservations, commits, and fund operations against scope '${pendingAction.scope}'. This can be reversed by unfreezing.`
        : `Unfreezing will re-enable reservations, commits, and fund operations against scope '${pendingAction.scope}'.`"
      :confirm-label="pendingAction.action === 'freeze' ? 'Freeze Budget' : 'Unfreeze Budget'"
      :danger="pendingAction.action === 'freeze'"
      @confirm="executeBudgetAction"
      @cancel="pendingAction = null"
    />

    <BudgetFundingDialog
      v-if="showFund && fundTarget"
      :target="fundTarget"
      v-model:form="fundForm"
      :loading="fundLoading"
      :error="fundError"
      @submit="submitFund"
      @cancel="closeFund"
    />

    <FormDialog v-if="showEditBudget" title="Edit Budget Config" submit-label="Save Changes" :loading="editBudgetLoading" :error="editBudgetError" @submit="submitEditBudget" @cancel="showEditBudget = false">
      <p class="muted-sm">Edit overdraft limit and commit overage policy for <span class="font-mono">{{ detail?.scope }}</span> ({{ detail?.unit }}).</p>
      <div>
        <label for="eb-overdraft" class="form-label">Overdraft Limit ({{ detail?.unit }})</label>
        <input id="eb-overdraft" v-model="editBudgetForm.overdraft_limit" type="number" min="0" step="1" class="form-input-mono" />
        <p class="muted-sm mt-0.5">Maximum debt allowed. Set to 0 to disable overdraft.</p>
      </div>
      <div>
        <label for="eb-overage" class="form-label">Commit Overage Policy</label>
        <select id="eb-overage" v-model="editBudgetForm.commit_overage_policy" class="form-select w-full">
          <option value="">Inherit from tenant</option>
          <option v-for="p in COMMIT_OVERAGE_POLICIES" :key="p" :value="p">{{ p }}</option>
        </select>
      </div>
    </FormDialog>

    <ExportDialog
      :format="showExportConfirm"
      :loaded-count="sortedBudgets.length"
      :has-more="hasMore"
      :max-rows="EXPORT_MAX_ROWS"
      item-noun-plural="budgets"
      @confirm="executeExport"
      @cancel="cancelExport"
    />
    <ExportProgressOverlay
      :open="exporting"
      :fetched="exportFetched"
      :cancellable="exportCancellable"
      item-noun-plural="budgets"
      @cancel="cancelBudgetExport"
    />

    <!-- Bulk-action setup (step 1). Collects action + amount/spent/reason
         before the preview walk. Split from the preview because the
         shared BulkActionPreviewDialog is filter-agnostic and doesn't
         render numeric fields — and budget bulk actions all need at
         least one numeric input (amount, or spent for RESET_SPENT). -->
    <FormDialog
      v-if="showBulkSetup"
      title="Bulk budget action"
      submit-label="Preview"
      :error="bulkSetupError"
      @submit="submitBulkSetup"
      @cancel="cancelBulkSetup"
    >
      <p class="muted-sm">Will apply to every budget matching the current filter for tenant <span class="font-mono">{{ selectedTenant }}</span>.</p>
      <div>
        <label for="bulk-op" class="form-label">Action</label>
        <select id="bulk-op" v-model="bulkSetupForm.action" required class="form-select w-full">
          <option value="CREDIT">Credit — add funds</option>
          <option value="DEBIT">Debit — remove funds</option>
          <option value="RESET">Reset — set exact allocated</option>
          <option value="RESET_SPENT">Reset spent — billing-period rollover</option>
          <option value="REPAY_DEBT">Repay debt — reduce debt</option>
        </select>
        <p class="muted-sm mt-0.5">{{ bulkActionHints[bulkSetupForm.action] }}</p>
      </div>
      <div>
        <label for="bulk-unit" class="form-label">Unit</label>
        <select id="bulk-unit" v-model="bulkSetupForm.unit" required class="form-select w-full">
          <option>USD_MICROCENTS</option>
          <option>TOKENS</option>
          <option>CREDITS</option>
          <option>RISK_POINTS</option>
        </select>
        <p class="muted-sm mt-0.5">Rows whose budget unit differs fail per-row with INVALID_TRANSITION — the bulk op does not abort.</p>
      </div>
      <div>
        <label for="bulk-amount" class="form-label">
          {{ bulkSetupForm.action === 'RESET_SPENT' ? 'Amount (new allocated)' : 'Amount' }}
        </label>
        <input id="bulk-amount" v-model="bulkSetupForm.amount" type="number" min="0" step="1" required class="form-input-mono" />
        <p class="muted-sm mt-0.5">
          {{ bulkSetupForm.action === 'RESET_SPENT'
              ? 'Sets each matching budget\'s allocated to this value. Spec requires amount for RESET_SPENT.'
              : 'Applied to every matching budget in the configured unit.' }}
        </p>
      </div>
      <div v-if="bulkSetupForm.action === 'RESET_SPENT'">
        <label for="bulk-spent" class="form-label">Spent override (optional)</label>
        <input id="bulk-spent" v-model="bulkSetupForm.spent" type="number" min="0" step="1" class="form-input-mono" placeholder="Leave blank to reset to zero" />
        <p class="muted-sm mt-0.5">Blank = reset spent to 0 on every matching budget.</p>
      </div>
      <div>
        <label for="bulk-reason" class="form-label">Reason (optional, for audit trail)</label>
        <input id="bulk-reason" v-model="bulkSetupForm.reason" maxlength="512" class="form-input" placeholder="Q2 billing-period rollover" />
      </div>
    </FormDialog>

    <!-- Bulk-action preview (step 2). Shared BulkActionPreviewDialog —
         walks listBudgets with the same server-side filter as the bulk
         submit and renders count + first-10 sample rows before arming
         Confirm. expected_count is sent on submit when the walk reached
         an exact total so COUNT_MISMATCH catches drift between preview
         and submit. DEBIT is visually marked as destructive (red
         Confirm). -->
    <BulkActionPreviewDialog
      v-if="filterBulkAction"
      :action-verb="actionVerb(filterBulkAction)"
      item-noun-singular="budget"
      item-noun-plural="budgets"
      :filter-description="filterBulkSummary"
      :loading="filterBulkPreview.previewLoading.value"
      :count="filterBulkPreview.previewCount.value"
      :samples="filterBulkPreview.previewSamples.value"
      :capped-at-max="filterBulkPreview.cappedAtMax.value"
      :capped-at-pages="filterBulkPreview.cappedAtPages.value"
      :reached-end="filterBulkPreview.reachedEnd.value"
      :error="filterBulkPreview.previewError.value"
      :submit-error="filterBulkSubmitError"
      :notice="filterBulkFrozenWarning"
      :submitting="filterBulkRunning"
      :confirm-danger="filterBulkAction === 'DEBIT'"
      @confirm="executeFilterBulk"
      @cancel="cancelFilterBulk"
    />

    <!-- Bulk-action result (step 3). Opens iff any row failed or was
         skipped — surfaces per-row error_code + message so operators
         can triage without tailing the browser console. Routes through
         the shared Slice-B BulkActionResultDialog. -->
    <BulkActionResultDialog
      v-if="bulkResult"
      :action-verb="bulkResult.actionVerb"
      item-noun-plural="budgets"
      :response="bulkResult.response"
      :label-by-id="bulkResult.labelById"
      :tenant-id="bulkResult.tenantId"
      @close="bulkResult = null"
    />
  </div>
</template>
