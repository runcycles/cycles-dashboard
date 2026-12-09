// Admin 0.1.25.60 made scope_prefix match whole path segments (the scope
// and its descendants). The Budgets scope box explains that and, when a
// scope prefix yields no rows, points the operator at Search.

import { describe, it, expect, beforeEach, vi } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import { setActivePinia, createPinia } from 'pinia'
import { useAuthStore } from '../stores/auth'
import type { Capabilities } from '../types'

const listBudgetsMock = vi.fn()
const listTenantsMock = vi.fn()
const listEventsMock = vi.fn()
const bulkActionBudgetsMock = vi.fn()
const fundBudgetMock = vi.fn()
const freezeBudgetMock = vi.fn()
const unfreezeBudgetMock = vi.fn()
const lookupBudgetMock = vi.fn()
const updateBudgetConfigMock = vi.fn()

vi.mock('../api/client', async () => {
  const actual = await vi.importActual<typeof import('../api/client')>('../api/client')
  return {
    ...actual,
    listBudgets: (...args: unknown[]) => listBudgetsMock(...args),
    listTenants: (...args: unknown[]) => listTenantsMock(...args),
    listEvents: (...args: unknown[]) => listEventsMock(...args),
    bulkActionBudgets: (...args: unknown[]) => bulkActionBudgetsMock(...args),
    fundBudget: (...args: unknown[]) => fundBudgetMock(...args),
    freezeBudget: (...args: unknown[]) => freezeBudgetMock(...args),
    unfreezeBudget: (...args: unknown[]) => unfreezeBudgetMock(...args),
    lookupBudget: (...args: unknown[]) => lookupBudgetMock(...args),
    updateBudgetConfig: (...args: unknown[]) => updateBudgetConfigMock(...args),
  }
})

const routeRef: { query: Record<string, string> } = { query: {} }

vi.mock('vue-router', async (importOriginal) => {
  const actual = await importOriginal<typeof import('vue-router')>()
  return {
    ...actual,
    useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
    useRoute: () => routeRef,
    RouterLink: { template: '<a><slot /></a>' },
  }
})

vi.mock('../composables/usePolling', async () => {
  const { createPollingMock } = await import('./helpers/createPollingMock')
  return { usePolling: createPollingMock }
})

// Bypass debounce so filter changes drive watchers synchronously.
vi.mock('../composables/useDebouncedRef', () => ({
  useDebouncedRef: <T>(source: { value: T }) => source,
}))

vi.mock('@tanstack/vue-virtual', async () => {
  const { computed, isRef } = await import('vue')
  return {
    useVirtualizer: (optsRef: unknown) => {
      const read = () => (isRef(optsRef) ? optsRef.value : optsRef) as { count: number; estimateSize: () => number }
      return computed(() => {
        const opts = read()
        const size = opts.estimateSize?.() ?? 56
        const items = Array.from({ length: opts.count }, (_, index) => ({
          index, key: index, start: index * size, size, end: (index + 1) * size, lane: 0,
        }))
        return { getVirtualItems: () => items, getTotalSize: () => opts.count * size }
      })
    },
  }
})

const FULL_CAPS: Capabilities = {
  view_overview: true, view_budgets: true, view_events: true,
  view_webhooks: true, view_audit: true, view_tenants: true,
  view_api_keys: true, view_policies: true,
  manage_budgets: true, manage_tenants: true, manage_api_keys: true,
  manage_webhooks: true, manage_policies: true, manage_reservations: true,
}

function stdMounts() {
  return { stubs: { RouterLink: { template: '<a><slot /></a>' }, Teleport: true } }
}

async function selectTenant(w: ReturnType<typeof mount>, id: string) {
  const select = w.find<HTMLSelectElement>('select#budget-tenant')
  expect(select.exists()).toBe(true)
  await select.setValue(id)
  await flushPromises()
}

describe('BudgetsView — scope prefix hint (admin 0.1.25.60)', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    const auth = useAuthStore()
    auth.apiKey = 'test-key'
    auth.capabilities = FULL_CAPS
    listBudgetsMock.mockReset()
    listTenantsMock.mockReset()
    listEventsMock.mockReset()
    bulkActionBudgetsMock.mockReset()
    fundBudgetMock.mockReset()
    freezeBudgetMock.mockReset()
    unfreezeBudgetMock.mockReset()
    lookupBudgetMock.mockReset()
    updateBudgetConfigMock.mockReset()
    routeRef.query = {}
    document.body.innerHTML = ''
    listTenantsMock.mockResolvedValue({
      tenants: [{ tenant_id: 'acme', name: 'Acme', status: 'ACTIVE', created_at: '2026-01-01T00:00:00Z' }],
      has_more: false,
    })
    listBudgetsMock.mockResolvedValue({ ledgers: [], has_more: false })
  })

  it('describes segment matching on the scope prefix input', async () => {
    const { default: BudgetsView } = await import('../views/BudgetsView.vue')
    const w = mount(BudgetsView, { global: stdMounts() })
    await flushPromises()

    const input = w.find<HTMLInputElement>('input#budget-scope')
    expect(input.attributes('placeholder')).toBe('tenant:acme/workspace:eng')
    expect(input.attributes('aria-describedby')).toBe('budget-scope-hint')
    expect(w.find('label[for="budget-scope"]').text()).toContain('(whole segments)')
    expect(w.find('#budget-scope-hint').text()).toBe('Whole segments only; use Search for partial names.')
    expect(input.attributes('title')).toBe('Whole segments only; use Search for partial names.')
  })

  it('sends the typed prefix as scope_prefix and explains an empty result', async () => {
    const { default: BudgetsView } = await import('../views/BudgetsView.vue')
    const w = mount(BudgetsView, { global: stdMounts() })
    await flushPromises()
    await selectTenant(w, 'acme')

    await w.find<HTMLInputElement>('input#budget-scope').setValue('tenant:acme/workspace:en')
    await flushPromises()

    const lastParams = listBudgetsMock.mock.calls.at(-1)?.[0] as Record<string, string>
    expect(lastParams.scope_prefix).toBe('tenant:acme/workspace:en')
    expect(w.text()).toContain('No budgets found')
    expect(w.text()).toContain('Scope prefix matches whole path segments')
    expect(w.text()).toContain('clear Scope prefix and use Search')
  })

  it('keeps the tenant hint when no scope prefix is set', async () => {
    const { default: BudgetsView } = await import('../views/BudgetsView.vue')
    const w = mount(BudgetsView, { global: stdMounts() })
    await flushPromises()

    expect(w.text()).toContain('Select a tenant to view budgets')
    expect(w.text()).not.toContain('clear Scope prefix')
  })
})
