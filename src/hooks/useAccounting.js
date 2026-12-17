import { useState, useEffect, useCallback } from 'react'
import { supabase } from '../lib/supabase'

// Statuses that are valid for invoicing — includes 'empty' so dispatched loads
// that were marked empty before invoicing can still be billed
const INVOICEABLE_STATUSES = ['covered', 'at_pickup', 'at_delivery', 'tonu', 'empty']

// ── Pending loads (not yet invoiced, have broker + price) ──────────────────
export function usePendingInvoices(company = 'all') {
  const [loads, setLoads]     = useState([])
  const [loading, setLoading] = useState(true)

  const fetch = useCallback(async () => {
    setLoading(true)
    let q = supabase
      .from('loads')
      .select('*')
      .is('invoiced_at', null)
      .not('price', 'is', null)
      .in('status', INVOICEABLE_STATUSES)
      .order('delivery_date', { ascending: false })
    if (company !== 'all') q = q.eq('company', company)
    const { data } = await q
    // TONU loads show even without a broker (broker may be added later before invoicing).
    // All other statuses require a broker to appear here.
    setLoads((data ?? []).filter(l => (l.broker || l.status === 'tonu') && !l.is_archived))
    setLoading(false)
  }, [company])

  useEffect(() => { fetch() }, [fetch])
  return { loads, loading, refetch: fetch }
}

// ── Invoice history ────────────────────────────────────────────────────────
export function useInvoiceHistory(company = 'all') {
  const [invoices, setInvoices] = useState([])
  const [loading,  setLoading]  = useState(true)

  const fetch = useCallback(async () => {
    setLoading(true)
    let q = supabase
      .from('invoices')
      .select('*')
      .order('created_at', { ascending: false })
      .limit(300)
    if (company !== 'all') q = q.eq('company', company)
    const { data } = await q
    const invoiceList = data ?? []

    // Enrich every invoice with load numbers and truck numbers pulled from the loads
    // table via invoice_id. Works for all invoices regardless of whether load_numbers
    // was stored on the invoice itself.
    if (invoiceList.length > 0) {
      const ids = invoiceList.map(i => i.id)
      const { data: invLoads } = await supabase
        .from('loads')
        .select('invoice_id, load_number, truck_number')
        .in('invoice_id', ids)

      const numMap   = {}
      const truckMap = {}
      for (const l of (invLoads ?? [])) {
        if (l.load_number) {
          if (!numMap[l.invoice_id]) numMap[l.invoice_id] = []
          numMap[l.invoice_id].push(l.load_number)
        }
        if (l.truck_number) {
          if (!truckMap[l.invoice_id]) truckMap[l.invoice_id] = new Set()
          truckMap[l.invoice_id].add(l.truck_number)
        }
      }

      setInvoices(invoiceList.map(inv => ({
        ...inv,
        load_numbers:  numMap[inv.id]?.length ? numMap[inv.id] : (inv.load_numbers ?? []),
        truck_numbers: truckMap[inv.id] ? [...truckMap[inv.id]] : [],
      })))
    } else {
      setInvoices([])
    }
    setLoading(false)
  }, [company])

  useEffect(() => { fetch() }, [fetch])
  return { invoices, loading, refetch: fetch }
}

// ── Loads for a given invoice ──────────────────────────────────────────────
// Three-tier lookup so old invoices never show $0:
//   1. load_ids UUID[] stored on the invoice (most reliable — survives load edits)
//   2. invoice_id on load rows (set when invoice was created)
//   3. invoice_number on load rows (legacy fallback)
export async function fetchInvoiceLoads(invoiceId, invoiceNumber, loadIds = []) {
  // Primary: use the load_ids array stored on the invoice record
  if (Array.isArray(loadIds) && loadIds.length > 0) {
    const { data } = await supabase
      .from('loads')
      .select('*')
      .in('id', loadIds)
    if ((data ?? []).length > 0) return data
  }

  // Fallback 1: invoice_id on load rows
  const { data, error } = await supabase
    .from('loads')
    .select('*')
    .eq('invoice_id', invoiceId)
  if (error) throw new Error(error.message)
  if ((data ?? []).length > 0) return data

  // Fallback 2: legacy loads only have invoice_number set
  if (invoiceNumber) {
    const { data: data2, error: err2 } = await supabase
      .from('loads')
      .select('*')
      .eq('invoice_number', invoiceNumber)
    if (err2) throw new Error(err2.message)
    return data2 ?? []
  }

  return []
}

// ── Peek at next invoice number without incrementing ──────────────────────
export async function peekNextInvoiceNumber(company = 'carat') {
  const { data } = await supabase
    .from('invoice_counter')
    .select('next_number')
    .eq('company', company)
    .single()

  if (data?.next_number) return String(data.next_number).padStart(5, '0')

  // Fallback: legacy id=1 row for carat
  if (company === 'carat') {
    const { data: legacy } = await supabase
      .from('invoice_counter').select('next_number').eq('id', 1).single()
    if (legacy) return String(legacy.next_number).padStart(5, '0')
  }
  return null
}

// ── Get + increment invoice number (per company) ──────────────────────────
export async function getNextInvoiceNumber(company = 'carat') {
  const { data, error } = await supabase
    .from('invoice_counter')
    .select('id, next_number')
    .eq('company', company)
    .single()

  if (error || !data) {
    // Fallback: try legacy id=1 row for carat, or generate timestamp-based
    if (company === 'carat') {
      const { data: legacy } = await supabase
        .from('invoice_counter').select('next_number').eq('id', 1).single()
      if (legacy) {
        await supabase.from('invoice_counter').update({ next_number: legacy.next_number + 1 }).eq('id', 1)
        return String(legacy.next_number).padStart(5, '0')
      }
    }
    return 'INV-' + Date.now().toString().slice(-6)
  }

  const num = data.next_number
  await supabase
    .from('invoice_counter')
    .update({ next_number: num + 1 })
    .eq('id', data.id)

  return String(num).padStart(5, '0')
}

// ── Create invoice + mark loads ────────────────────────────────────────────
export async function createInvoice(invoiceData, loadIds, loads = []) {
  const invNum = await getNextInvoiceNumber(invoiceData.company || 'carat')
  const load_numbers = loads.map(l => l.load_number).filter(Boolean)

  // Try to store load_ids for reliable future lookup (survives load edits).
  // If the column doesn't exist yet, fall back gracefully without it.
  let invoiceRecord = { ...invoiceData, invoice_number: invNum, load_numbers }
  let invoice = null

  const tryWithIds = async () => {
    const { data, error } = await supabase
      .from('invoices')
      .insert([{ ...invoiceRecord, load_ids: loadIds }])
      .select()
      .single()
    if (error) throw error
    return data
  }
  const tryWithoutIds = async () => {
    const { data, error } = await supabase
      .from('invoices')
      .insert([invoiceRecord])
      .select()
      .single()
    if (error) throw new Error(error.message)
    return data
  }

  try {
    invoice = await tryWithIds()
  } catch {
    // Column may not exist yet — fall back
    invoice = await tryWithoutIds()
  }

  const invErr = !invoice
  if (invErr) throw new Error('Failed to create invoice')

  const { error: loadErr } = await supabase
    .from('loads')
    .update({
      invoiced_at:    new Date().toISOString(),
      invoice_id:     invoice.id,
      invoice_number: invNum,
    })
    .in('id', loadIds)
  if (loadErr) throw new Error(loadErr.message)

  return invoice
}

// ── Archive a load (removes from pending invoices) ────────────────────────
export async function archiveLoad(id) {
  const { error } = await supabase
    .from('loads')
    .update({ is_archived: true })
    .eq('id', id)
  if (error) throw new Error(error.message)
}

// ── Un-archive a load (restore to pending invoices) ───────────────────────
export async function unarchiveLoad(id) {
  const { error } = await supabase
    .from('loads')
    .update({ is_archived: false })
    .eq('id', id)
  if (error) throw new Error(error.message)
}

// ── Archived loads (pending invoicing, manually archived) ─────────────────
export function useArchivedInvoiceLoads(company = 'all') {
  const [loads, setLoads]     = useState([])
  const [loading, setLoading] = useState(true)

  const fetch = useCallback(async () => {
    setLoading(true)
    let q = supabase
      .from('loads')
      .select('*')
      .is('invoiced_at', null)
      .eq('is_archived', true)
      .order('delivery_date', { ascending: false })
    if (company !== 'all') q = q.eq('company', company)
    const { data } = await q
    setLoads(data ?? [])
    setLoading(false)
  }, [company])

  useEffect(() => { fetch() }, [fetch])
  return { loads, loading, refetch: fetch }
}

// ── Unsent invoices summary (for widget — no row limit) ───────────────────
export function useUnsentInvoicesSummary(company = 'all') {
  const [count,   setCount]   = useState(0)
  const [amount,  setAmount]  = useState(0)
  const [loading, setLoading] = useState(true)

  const fetch = useCallback(async () => {
    setLoading(true)
    let q = supabase
      .from('invoices')
      .select('total')
      .eq('is_archived', false)
      .eq('sent_to_factoring', false)
    if (company !== 'all') q = q.eq('company', company)
    const { data } = await q
    const rows = data ?? []
    setCount(rows.length)
    setAmount(rows.reduce((s, r) => s + (Number(r.total) || 0), 0))
    setLoading(false)
  }, [company])

  useEffect(() => { fetch() }, [fetch])
  return { count, amount, loading, refetch: fetch }
}

// ── Mark invoice(s) as sent to factoring company ──────────────────────────
export async function markInvoiceSent(id) {
  const { error } = await supabase
    .from('invoices')
    .update({ sent_to_factoring: true })
    .eq('id', id)
  if (error) throw new Error(error.message)
}

export async function markInvoiceUnsent(id) {
  const { error } = await supabase
    .from('invoices')
    .update({ sent_to_factoring: false })
    .eq('id', id)
  if (error) throw new Error(error.message)
}

export async function markInvoicesSent(ids) {
  const { error } = await supabase
    .from('invoices')
    .update({ sent_to_factoring: true })
    .in('id', ids)
  if (error) throw new Error(error.message)
}

// ── Archive an invoice (void / mistake) ──────────────────────────────────
export async function archiveInvoice(id) {
  const { error } = await supabase
    .from('invoices')
    .update({ is_archived: true })
    .eq('id', id)
  if (error) throw new Error(error.message)
}

// ── Un-archive an invoice (restore voided invoice) ────────────────────────
export async function unarchiveInvoice(id) {
  const { error } = await supabase
    .from('invoices')
    .update({ is_archived: false })
    .eq('id', id)
  if (error) throw new Error(error.message)
}

// ── Update a single field on a load (e.g. correcting load_number from invoice) ──
export async function updateLoadField(loadId, fields) {
  const { error } = await supabase
    .from('loads')
    .update(fields)
    .eq('id', loadId)
  if (error) throw new Error(error.message)
}

// ── Find loads by load number (for manual re-linking to invoices) ─────────
export async function findLoadsByNumbers(loadNumbers, company) {
  let q = supabase
    .from('loads')
    .select('*')
    .in('load_number', loadNumbers)
  if (company && company !== 'all') q = q.eq('company', company)
  const { data, error } = await q
  if (error) throw new Error(error.message)
  return data ?? []
}

// ── Re-link loads to an existing invoice (repair broken links) ────────────
// Stamps invoice_id/invoice_number back onto loads and updates load_ids on invoice.
export async function relinkLoadsToInvoice(invoiceId, invoiceNumber, loadIds) {
  // Update the invoice's load_ids (best-effort — column may not exist yet)
  try {
    await supabase.from('invoices').update({ load_ids: loadIds }).eq('id', invoiceId)
  } catch { /* ignore if column missing */ }

  // Stamp the loads with the correct invoice reference
  const { error } = await supabase
    .from('loads')
    .update({
      invoice_id:     invoiceId,
      invoice_number: invoiceNumber,
      invoiced_at:    new Date().toISOString(),
    })
    .in('id', loadIds)
  if (error) throw new Error(error.message)
}

// ── Update existing invoice metadata (for re-export) ──────────────────────
export async function updateInvoice(invoiceId, data) {
  const { data: inv, error } = await supabase
    .from('invoices')
    .update(data)
    .eq('id', invoiceId)
    .select()
    .single()
  if (error) throw new Error(error.message)
  return inv
}

// ── Driver loads for paystub (only unpaid loads) ───────────────────────────
// dateField: 'pickup_date' | 'delivery_date' — which date to filter the range by
// profileType: 'owner_operator' | 'company' — OO still gets paid for TONU loads; company drivers do not
export async function fetchDriverLoads(driverName, startDate, endDate, dateField = 'pickup_date', profileType = 'company') {
  let q = supabase
    .from('loads')
    .select('*')
    .eq('driver_name', driverName)
    .is('paid_at', null)
    .order(dateField, { ascending: true })

  if (profileType !== 'owner_operator') {
    q = q.neq('status', 'tonu')
  }

  const { data, error } = await q
  if (error) throw new Error(error.message)

  const primaryLoads = (data ?? []).filter(l => {
    const d = l[dateField] || l.date
    return d >= startDate && d <= endDate
  })

  // Also fetch loads where this driver did a recovery (truck broke down, they finished the load)
  let rq = supabase
    .from('loads')
    .select('*')
    .eq('recovery_driver_name', driverName)
    .is('paid_at', null)
    .order(dateField, { ascending: true })

  const { data: rData } = await rq
  const recoveryLoads = (rData ?? [])
    .filter(l => {
      const d = l[dateField] || l.date
      return d >= startDate && d <= endDate
    })
    .map(l => ({ ...l, _isRecovery: true }))

  // Merge: recovery loads that aren't already in primaryLoads (by id)
  const primaryIds = new Set(primaryLoads.map(l => l.id))
  const newRecovery = recoveryLoads.filter(l => !primaryIds.has(l.id))

  return [...primaryLoads, ...newRecovery]
}

// ── YTD summary ───────────────────────────────────────────────────────────
export function useYTDSummary(company = 'all', year = new Date().getFullYear()) {
  const [rows,    setRows]    = useState([])
  const [loading, setLoading] = useState(true)

  const load = useCallback(async () => {
    setLoading(true)
    const from = `${year}-01-01`
    const to   = `${year}-12-31`
    let q = supabase
      .from('paystubs')
      .select('driver_name, company, load_total, grand_total, additions, deductions, start_date')
      .gte('start_date', from)
      .lte('start_date', to)
      .order('driver_name')
    if (company !== 'all') q = q.eq('company', company)
    const { data } = await q

    // Aggregate by driver
    const map = {}
    for (const ps of (data ?? [])) {
      if (!map[ps.driver_name]) {
        map[ps.driver_name] = {
          driver_name:  ps.driver_name,
          company:      ps.company,
          paystubCount: 0,
          gross:        0,
          addTotal:     0,
          dedTotal:     0,
          net:          0,
          addsByLabel:  {},
          dedsByLabel:  {},
          paystubs:     [],   // individual statements
        }
      }
      const d = map[ps.driver_name]
      d.paystubCount++
      d.gross += Number(ps.load_total)  || 0
      d.net   += Number(ps.grand_total) || 0

      // Per-statement add/ded totals for the statement list
      let psAddTotal = 0
      let psDedTotal = 0
      ;(ps.additions || []).forEach(a => {
        if (!a.label || !a.amount) return
        d.addsByLabel[a.label] = (d.addsByLabel[a.label] || 0) + Number(a.amount)
        d.addTotal += Number(a.amount)
        psAddTotal += Number(a.amount)
      })
      ;(ps.deductions || []).forEach(ded => {
        if (!ded.label || !ded.amount) return
        d.dedsByLabel[ded.label] = (d.dedsByLabel[ded.label] || 0) + Number(ded.amount)
        d.dedTotal += Number(ded.amount)
        psDedTotal += Number(ded.amount)
      })

      d.paystubs.push({
        start_date: ps.start_date,
        end_date:   ps.end_date,
        gross:      Number(ps.load_total)  || 0,
        addTotal:   psAddTotal,
        dedTotal:   psDedTotal,
        net:        Number(ps.grand_total) || 0,
      })
    }

    setRows(Object.values(map).sort((a, b) => a.driver_name.localeCompare(b.driver_name)))
    setLoading(false)
  }, [company, year])

  useEffect(() => { load() }, [load])
  return { rows, loading, refresh: load }
}

// ── Paystub history ────────────────────────────────────────────────────────
export function usePaystubHistory(company = 'all') {
  const [paystubs, setPaystubs] = useState([])
  const [loading,  setLoading]  = useState(true)

  const refresh = useCallback(async () => {
    setLoading(true)
    let q = supabase
      .from('paystubs')
      .select('*')
      .order('created_at', { ascending: false })
      .limit(300)
    if (company !== 'all') q = q.eq('company', company)
    const { data } = await q
    setPaystubs(data ?? [])
    setLoading(false)
  }, [company])

  useEffect(() => { refresh() }, [refresh])
  return { paystubs, loading, refresh }
}

// ── Fetch the partner paystub for a team paystub ──────────────────────────
// Driver 1 has split_pct (no team_load_ids); Driver 2 has team_load_ids.
export async function fetchPartnerPaystub(ps, loads) {
  if (ps.team_load_ids?.length) {
    // This is Driver 2 — find Driver 1 via the first team_load_id
    const { data: load } = await supabase
      .from('loads').select('paystub_id').eq('id', ps.team_load_ids[0]).single()
    if (!load?.paystub_id) return null
    const { data: d1 } = await supabase
      .from('paystubs').select('*').eq('id', load.paystub_id).single()
    return d1 ?? null
  }
  if (ps.split_pct != null && loads?.length) {
    // This is Driver 1 — find Driver 2 whose team_load_ids contains one of our loads
    const { data: d2list } = await supabase
      .from('paystubs').select('*')
      .filter('team_load_ids', 'cs', JSON.stringify([loads[0].id]))
    return d2list?.[0] ?? null
  }
  return null
}

// ── Loads belonging to a saved paystub ────────────────────────────────────
export async function fetchPaystubLoads(paystubId) {
  // For team (driver 2) paystubs the loads are stored in team_load_ids
  const { data: ps } = await supabase.from('paystubs').select('team_load_ids').eq('id', paystubId).single()
  let q = supabase.from('loads').select('*')
  if (ps?.team_load_ids?.length) {
    q = q.in('id', ps.team_load_ids)
  } else {
    q = q.eq('paystub_id', paystubId)
  }
  const { data, error } = await q
  if (error) throw new Error(error.message)
  return data ?? []
}

// ── Create team (driver 2) paystub — does not mark loads paid, stores load IDs ──
export async function createTeamPaystub(paystubData, loadIds) {
  const { data: paystub, error: psErr } = await supabase
    .from('paystubs')
    .insert([{ ...paystubData, team_load_ids: loadIds }])
    .select()
    .single()
  if (psErr) throw new Error(psErr.message)
  return paystub
}

// ── Void a paystub: unmark its loads, delete it (and its team partner if any) ──
export async function voidPaystub(paystubId) {
  const { data: ps, error: psErr } = await supabase
    .from('paystubs')
    .select('id, driver_name, start_date, end_date, team_load_ids, company')
    .eq('id', paystubId)
    .single()
  if (psErr) throw new Error(psErr.message)

  const idsToDelete = [paystubId]

  if (ps.team_load_ids?.length) {
    // This is Driver 2's paystub. Find Driver 1 by looking at which paystub
    // marked the shared loads as paid (most reliable way to find the partner).
    const sampleLoadId = ps.team_load_ids[0]
    const { data: load } = await supabase
      .from('loads')
      .select('paystub_id')
      .eq('id', sampleLoadId)
      .single()
    if (load?.paystub_id && load.paystub_id !== paystubId) {
      // Unmark loads paid by Driver 1
      await supabase
        .from('loads')
        .update({ paid_at: null, paystub_id: null })
        .eq('paystub_id', load.paystub_id)
      idsToDelete.push(load.paystub_id)
    }
  } else {
    // This is Driver 1 (or a solo paystub). Unmark their loads.
    const { error: loadErr } = await supabase
      .from('loads')
      .update({ paid_at: null, paystub_id: null })
      .eq('paystub_id', paystubId)
    if (loadErr) throw new Error(loadErr.message)

    // Find Driver 2's paystub by matching date range + company (team_load_ids not null).
    // Use filter() which is more reliable for JSONB not-null checks in PostgREST.
    const { data: partners } = await supabase
      .from('paystubs')
      .select('id')
      .eq('start_date', ps.start_date)
      .eq('end_date',   ps.end_date)
      .eq('company',    ps.company)
      .neq('id',        paystubId)
      .filter('team_load_ids', 'not.is', null)
    if (partners?.length) {
      idsToDelete.push(...partners.map(p => p.id))
    }
  }

  const { error: delErr } = await supabase.from('paystubs').delete().in('id', idsToDelete)
  if (delErr) throw new Error(delErr.message)
}

// ── Update an existing paystub record (optionally link new loads to it) ──
export async function updatePaystub(id, paystubData, newLoadIds = []) {
  const { error } = await supabase
    .from('paystubs')
    .update(paystubData)
    .eq('id', id)
  if (error) throw new Error(error.message)

  // Mark any newly-added loads as paid and link them to this paystub
  if (newLoadIds.length > 0) {
    const { error: loadErr } = await supabase
      .from('loads')
      .update({ paid_at: new Date().toISOString(), paystub_id: id })
      .in('id', newLoadIds)
    if (loadErr) throw new Error(loadErr.message)
  }
}

// ── Save paystub + mark loads as paid ─────────────────────────────────────
export async function createPaystub(paystubData, loadIds) {
  const { data: paystub, error: psErr } = await supabase
    .from('paystubs')
    .insert([paystubData])
    .select()
    .single()
  if (psErr) throw new Error(psErr.message)

  if (loadIds.length > 0) {
    const { error: loadErr } = await supabase
      .from('loads')
      .update({ paid_at: new Date().toISOString(), paystub_id: paystub.id })
      .in('id', loadIds)
    if (loadErr) throw new Error(loadErr.message)
  }

  return paystub
}
