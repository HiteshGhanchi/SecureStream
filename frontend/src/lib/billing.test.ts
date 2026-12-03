import { describe, expect, it } from 'vitest'
import { formatMoney } from './billing'

describe('formatMoney', () => {
  it('reads amounts in the currency’s minor unit', () => {
    expect(formatMoney(4900, 'USD')).toMatch(/49\.00/)
    expect(formatMoney(1000, 'JPY')).toMatch(/1,000/) // yen has no minor unit
    expect(formatMoney(1000, 'JPY')).not.toMatch(/10\b/)
  })
})
