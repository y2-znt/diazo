// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { setLocale } from '../src/lib/i18n'
import { timeShort } from '../src/lib/time'

const NOW = Date.UTC(2026, 11, 22, 12)
const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

beforeEach(() => {
  vi.useFakeTimers({ now: NOW })
})
afterEach(() => {
  setLocale('en')
  vi.useRealTimers()
})

describe('timeShort', () => {
  it.each([
    [-MINUTE, 'now', 'agora'],
    [0, 'now', 'agora'],
    [MINUTE - 1, 'now', 'agora'],
    [MINUTE, '1m', '1 min'],
    [HOUR - 1, '59m', '59 min'],
    [3 * HOUR, '3h', '3 h'],
    [DAY - 1, '23h', '23 h'],
    [2 * DAY, '2d', '2 d'],
  ])('says %i ms ago as %s, and as %s in Portuguese', (age, english, portuguese) => {
    setLocale('en')
    expect(timeShort(NOW - age)).toBe(english)
    setLocale('pt-BR')
    expect(timeShort(NOW - age)).toBe(portuguese)
  })
})
