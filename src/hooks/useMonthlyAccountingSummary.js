import { useState, useEffect, useMemo } from 'react'
import { supabase } from '../lib/supabase'

function getWeekStart(isoDate) {
  const d = new Date(isoDate + 'T12:00:00')
  const day = d.getDay()
  const sinceThursday = (day - 4 + 7) % 7
  const thu = new Date(d)
  thu.setDate(d.getDate() - sinceThursday)
  return thu.toISOString().split('T')[0]
}

function getWeekEnd(thuStart) {
  const d = new Date(thuStart + 'T12:00:00')
  d.setDate(d.getDate() + 6)
  return d.toISOString().split('T')[0]
}

function monthOf(isoDate) {
  return isoDate ? new Date(isoDate + 'T12:00:00').getMonth() : null
}

function emptyWeek(start) {
  return { start, end: getWeekEnd(start), gross: 0, payroll: 0, fuel: 0, maintenance: 0, miles: 0 }
}

function addToWeek(weeksMap, dateStr, fields) {
  const wk = getWeekStart(dateStr)
  if (!weeksMap[wk]) weeksMap[wk] = emptyWeek(wk)
  Object.entries(fields).forEach(([k, v]) => { weeksMap[wk][k] += v })
}

export function useMonthlyAccountingSummary(year, company) {
  const [loads,       setLoads]       = useState([])
  const [paystubs,    setPaystubs]    = useState([])
  const [fuel,        setFuel]        = useState([])
  const [maintenance, setMaintenance] = useState([])
  const [loading,     setLoading]     = useState(true)
  const [tick,        setTick]        = useState(0)

  const refetch = () => setTick(t => t + 1)

  useEffect(() => {
    if (!year) return
    setLoading(true)
    const from = `${year}-01-01`
    const to   = `${year}-12-31`

    async function fetchAll() {
      // Two simple queries instead of a complex OR — avoids PostgREST and() grouping issues.
      // byDate: loads entered this year (covers the vast majority).
      // byPickup: pre-booked loads entered in a prior year but with pickup in this year.
      const LOAD_COLS = 'id,price,total_miles,pickup_date,date,company,status,truck_number'
      const [byDate, byPickup, paystubsRes, fuelRes, maintRes] = await Promise.all([
        supabase.from('loads').select(LOAD_COLS).gte('date', from).lte('date', to).limit(10000),
        supabase.from('loads').select(LOAD_COLS).not('pickup_date', 'is', null).gte('pickup_date', from).lte('pickup_date', to).limit(10000),
        supabase
          .from('paystubs')
          .select('id,grand_total,start_date,company')
          .gte('start_date', from)
          .lte('start_date', to)
          .limit(5000),
        supabase.rpc('get_fuel_weekly_by_company', { p_year: Number(year) }),
        supabase
          .from('maintenance_records')
          .select('id,amount,date,company')
          .gte('date', from)
          .lte('date', to)
          .limit(5000),
      ])
      if (byDate.error)   console.error('[Monthly] byDate error:', byDate.error)
      if (byPickup.error) console.error('[Monthly] byPickup error:', byPickup.error)
      console.log('[Monthly] byDate rows:', byDate.data?.length ?? 0, 'byPickup rows:', byPickup.data?.length ?? 0)
      const merged = [...(byDate.data ?? []), ...(byPickup.data ?? [])]
      const unique = [...new Map(merged.map(l => [l.id, l])).values()]
      console.log('[Monthly] unique loads total:', unique.length)
      // Log Nov 12-18 loads specifically
      const nov12 = unique.filter(l => {
        const d = l.pickup_date || l.date
        return d >= '2026-11-12' && d <= '2026-11-18'
      })
      console.log('[Monthly] Nov 12-18 loads:', nov12.length, nov12.map(l => ({ id: l.id, price: l.price, date: l.date, pickup_date: l.pickup_date, status: l.status })))
      setLoads(unique)
      setPaystubs(paystubsRes.data ?? [])
      setFuel(fuelRes.data ?? [])
      setMaintenance(maintRes.data ?? [])
      setLoading(false)
    }

    fetchAll()
  }, [year, company, tick])

  const months = useMemo(() => {
    const NON_REVENUE = new Set(['home', 'broken', 'no_driver'])

    const result = Array.from({ length: 12 }, () => ({
      gross: 0, payroll: 0, fuel: 0, maintenance: 0, miles: 0,
      weeks: {}, weekTrucks: {},
    }))

    const matchesCompany = r => !company || company === 'all' || r.company === company

    for (const l of loads) {
      if (!matchesCompany(l)) continue
      if (NON_REVENUE.has(l.status)) continue
      const dateStr = l.pickup_date || l.date
      if (!dateStr) continue
      // Use the Thursday week-start to assign loads to months so that weeks
      // spanning a month boundary stay whole — matching the weekly summary view.
      const weekStart = getWeekStart(dateStr)
      const m = monthOf(weekStart)
      if (m == null) continue
      const price = Number(l.price) || 0
      const miles = Number(l.total_miles) || 0
      result[m].gross += price
      result[m].miles += miles
      addToWeek(result[m].weeks, dateStr, { gross: price, miles })
      const truckNum = (l.truck_number || '').trim()
      if (truckNum) {
        if (!result[m].weekTrucks[weekStart]) result[m].weekTrucks[weekStart] = new Set()
        result[m].weekTrucks[weekStart].add(truckNum)
      }
    }

    for (const p of paystubs) {
      if (!matchesCompany(p) || !p.start_date) continue
      const m = monthOf(p.start_date)
      if (m == null) continue
      const amt = Number(p.grand_total) || 0
      result[m].payroll += amt
      addToWeek(result[m].weeks, p.start_date, { payroll: amt })
    }

    // fuel is now weekly aggregates from the RPC: {week_start, company, fuel}
    for (const f of fuel) {
      if (!matchesCompany(f) || !f.week_start) continue
      const m = monthOf(f.week_start)
      if (m == null) continue
      const amt = Number(f.fuel) || 0
      result[m].fuel += amt
      if (!result[m].weeks[f.week_start]) result[m].weeks[f.week_start] = emptyWeek(f.week_start)
      result[m].weeks[f.week_start].fuel += amt
    }

    for (const rec of maintenance) {
      if (!matchesCompany(rec) || !rec.date) continue
      const m = monthOf(rec.date)
      if (m == null) continue
      const amt = Number(rec.amount) || 0
      result[m].maintenance += amt
      addToWeek(result[m].weeks, rec.date, { maintenance: amt })
    }

    return result.map(m => {
      const weeklyCounts = Object.values(m.weekTrucks).map(s => s.size).filter(n => n > 0)
      const avgTrucks = weeklyCounts.length > 0
        ? Math.round(weeklyCounts.reduce((s, v) => s + v, 0) / weeklyCounts.length)
        : null
      return {
        ...m,
        avgTrucks,
        weekTrucks: undefined,
        weeks: Object.values(m.weeks).sort((a, b) => a.start.localeCompare(b.start)),
      }
    })
  }, [loads, paystubs, fuel, maintenance, company])

  return { months, loading, refetch }
}
