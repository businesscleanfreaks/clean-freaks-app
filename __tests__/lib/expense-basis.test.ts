import { describe, it, expect } from 'vitest'
import { expenseBasisLabel, projectedExpenseBasis, readBudget } from '@/lib/expense-basis'
import { createScheduleSchema, updateScheduleSchema } from '@/lib/validations'

const fmt = (n: number) => `$${n.toLocaleString('en-US')}`

describe('the expenses the projected net profit subtracts', () => {
  it('uses a saved budget when it has anything in it', () => {
    expect(projectedExpenseBasis(4447, [1000])).toEqual({ amount: 4447, source: 'budget' })
  })

  it('falls back to the average of the months with expenses logged', () => {
    // Josh, Oct 27: no budget saved, so net profit was gross profit "after $0".
    expect(projectedExpenseBasis(0, [0, 0, 4000, 4894])).toEqual({ amount: 4447, source: 'logged' })
  })

  it('says so when there are no expenses at all', () => {
    const basis = projectedExpenseBasis(0, [0, 0])
    expect(basis).toEqual({ amount: 0, source: 'none' })
    expect(expenseBasisLabel(basis, fmt)).toBe('no expenses entered yet')
    expect(expenseBasisLabel({ amount: 4447, source: 'logged' }, fmt)).toBe('after $4,447/mo expenses (average of logged months)')
  })

  it('reads a saved budget field by field', () => {
    // One blank field used to throw the whole budget away.
    const keys = ['software', 'insurance', 'marketing'] as const
    expect(readBudget({ software: 120, insurance: null, marketing: '' }, keys)).toEqual({ software: 120, insurance: 0, marketing: 0 })
    expect(readBudget(null, keys)).toEqual({ software: 0, insurance: 0, marketing: 0 })
  })
})

describe('a weekly schedule names its days', () => {
  const base = {
    locationId: '11111111-1111-4111-8111-111111111111',
    startDate: '2026-11-02', defaultClientRate: 100, defaultSubcontractorRate: 60,
    clientPayType: 'PER_CLEAN', subcontractorPayType: 'PER_CLEAN', timeType: 'SPECIFIC', startTime: '09:00',
  }

  it('is refused without a day', () => {
    const res = createScheduleSchema.safeParse({ ...base, frequency: 'EVERY_4_WEEKS', daysOfWeek: '[]' })
    expect(res.success).toBe(false)
    expect(res.success ? '' : res.error.errors[0].message).toBe('Pick at least one day of the week')
  })

  it('is accepted with one, and a monthly schedule needs none', () => {
    expect(createScheduleSchema.safeParse({ ...base, frequency: 'BI_WEEKLY', daysOfWeek: '[5]' }).success).toBe(true)
    expect(createScheduleSchema.safeParse({ ...base, frequency: '2X_MONTHLY', daysOfWeek: null, monthlyPattern: '{"type":"FIXED_DATES","dates":[7,21]}' }).success).toBe(true)
  })

  it('still lets an old schedule without days be stopped or retimed', () => {
    expect(updateScheduleSchema.safeParse({ isActive: false }).success).toBe(true)
    expect(updateScheduleSchema.safeParse({ startTime: '10:00' }).success).toBe(true)
    expect(updateScheduleSchema.safeParse({ frequency: 'WEEKLY', daysOfWeek: '[]' }).success).toBe(false)
  })
})
