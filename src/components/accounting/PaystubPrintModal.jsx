import { useState } from 'react'
import { useCompanySettings } from '../../hooks/useSettings'

const LOGOS = {
  carat:       '/logo-carat.png',
  pro_freight: '/logo-pro-freight.png',
}

const fmt = n => '$' + Number(n).toLocaleString('en-US', { minimumFractionDigits: 2 })

// Return "City, ST" from a "City, State Zip" string
function cityState(loc) {
  if (!loc) return '—'
  const parts = loc.split(',')
  if (parts.length >= 2) {
    const city = parts[0].trim()
    const stateWord = parts[1].trim().split(' ')[0]  // first word after comma = state abbrev
    return stateWord ? `${city}, ${stateWord}` : city
  }
  return parts[0].trim() || '—'
}

export default function PaystubPrintModal({
  driver, profile, startDate, endDate,
  loads, loadPay, additions, deductions,
  commissionPct, fuelText, company,
  teamInfo,
  onMarkPaid, isHistory, isEdit, onEdit, onVoid, voidingId, onClose,
}) {
  const [saving, setSaving] = useState(false)
  const { companies } = useCompanySettings()
  const coSettings = company === 'pro_freight' ? companies.company_pro_freight : companies.company_carat
  const co = { ...coSettings, logo: LOGOS[company] || LOGOS.carat }
  const today  = new Date().toLocaleDateString('en-US', { year: 'numeric', month: 'short', day: 'numeric' })

  const isOO       = profile?.profile_type === 'owner_operator'
  const isPerMile  = profile?.pay_type === 'per_mile' && !isOO
  const isFlatRate = profile?.pay_type === 'flat_rate' && !isOO

  async function handleMarkPaid() {
    if (!onMarkPaid) return
    setSaving(true)
    try { await onMarkPaid() }
    catch (e) { alert('Error: ' + e.message); setSaving(false) }
  }

  function handlePrint() {
    const el = document.getElementById('print-area')
    if (!el) { window.print(); return }

    // Collect all stylesheet <link> tags (they have absolute hrefs already)
    const cssLinks = Array.from(document.querySelectorAll('link[rel="stylesheet"]'))
      .map(l => `<link rel="stylesheet" href="${l.href}">`)
      .join('\n')

    const win = window.open('', '_blank')
    if (!win) { window.print(); return }  // fallback if popup blocked

    win.document.write(`<!DOCTYPE html>
<html>
<head>
<meta charset="UTF-8">
<base href="${window.location.origin}">
${cssLinks}
<style>
  @page { margin: 0.5in; size: letter portrait; }
  body { margin: 0; padding: 0; background: #fff; }
  .no-print { display: none !important; }
</style>
</head>
<body>${el.innerHTML}</body>
</html>`)
    win.document.close()

    // Give CSS time to load, then print
    setTimeout(() => {
      win.focus()
      win.print()
      setTimeout(() => win.close(), 500)
    }, 700)
  }

  const loadTotal  = isFlatRate
    ? (Number(profile?.pay_rate) || 0)
    : loads.reduce((s, l) => s + (Number(loadPay[l.id]?.amount) || 0), 0)
  const addTotal   = additions.reduce((s, a) => s + (Number(a.amount) || 0), 0)
  const dedTotal   = deductions.reduce((s, d) => s + (Number(d.amount) || 0), 0)
  const grandTotal = loadTotal + addTotal - dedTotal

  return (
    <div className="modal-overlay" onClick={e => e.target === e.currentTarget && onClose()}>
      <div className="modal modal-wide">

        <div className="modal-header no-print">
          <div className="modal-title">Paystub Preview — {driver.name}</div>
          <button className="modal-close" onClick={onClose}>✕</button>
        </div>

        <div className="modal-body">
          <div className="print-doc" id="print-area">

            {/* Header */}
            <div className="inv-header">
              <div style={{ display: 'flex', alignItems: 'center', gap: 16 }}>
                <img
                  src={co.logo}
                  alt={co.name}
                  className="inv-logo"
                  onError={e => { e.target.style.display = 'none' }}
                />
                <div className="inv-company">
                  <div className="inv-company-name">{co.name}</div>
                  {co.address && <div>{co.address}</div>}
                  {co.city    && <div>{co.city}</div>}
                  {co.phone   && <div>Phone: {co.phone}</div>}
                </div>
              </div>
              <div className="inv-meta">
                <div className="inv-title" style={{ fontSize: 18 }}>DRIVER PAY REPORT</div>
                <table className="inv-meta-table">
                  <tbody>
                    <tr><td>Driver</td>      <td><strong>{driver.name}</strong></td></tr>
                    {driver.phone    && <tr><td>Phone</td>      <td>{driver.phone}</td></tr>}
                    {driver.hometown && <tr><td>Location</td>   <td>{driver.hometown}</td></tr>}
                    <tr><td>Report Date</td> <td>{today}</td></tr>
                    <tr><td>Period</td>      <td>{startDate} – {endDate}</td></tr>
                    {profile && (
                      <tr>
                        <td>Type</td>
                        <td>{isOO ? 'Owner Operator' : `Company Driver${isPerMile ? ` · $${profile.pay_rate}/mi` : isFlatRate ? ` · $${Number(profile.pay_rate).toLocaleString('en-US')}/week flat rate` : ''}`}</td>
                      </tr>
                    )}
                    {teamInfo && (
                      <tr>
                        <td>Team Driver</td>
                        <td><span style={{ background: '#E0F2FE', color: '#0369A1', padding: '1px 6px', borderRadius: 4, fontSize: 11, fontWeight: 600 }}>TEAM</span> {teamInfo.splitPct}% share · Partner: {teamInfo.driver2}</td>
                      </tr>
                    )}
                  </tbody>
                </table>
              </div>
            </div>

            {/* Load table */}
            <table className="inv-loads-table">
              <thead>
                <tr>
                  <th>Load #</th>
                  <th>Pickup</th>
                  <th>Origin</th>
                  <th>Delivery</th>
                  <th>Destination</th>
                  {!isFlatRate && <><th>Loaded Mi</th><th>Empty Mi</th><th>Rate</th></>}
                  {!isFlatRate && <th>{isOO ? 'Gross' : 'Pay'}</th>}
                </tr>
              </thead>
              <tbody>
                {loads.flatMap(l => {
                  const pay     = loadPay[l.id] || {}
                  const emptyMi = pay.emptyMiles ?? l.empty_miles
                  const rateCell = isPerMile
                    ? ((pay.payType ?? 'per_mile') === 'flat' ? 'Flat Rate' : `$${pay.rate || profile?.pay_rate || '—'}/mi`)
                    : isOO ? '—' : 'Flat Rate'
                  const loadNumCell = l.status === 'tonu'
                    ? <><span className="tonu-badge" style={{ marginRight: 4 }}>TONU</span>{l.load_number || ''}</>
                    : (l.load_number || '—')

                  // Multi-stop: if stops array has more than 1 pickup OR more than 1 delivery
                  const rawStops = (l.stops || []).filter(s => s.location || s.date)
                  const isMultiStop = rawStops.length > 2

                  // Sort stops chronologically so pickups always appear before deliveries
                  // on the paystub (e.g. PU→DEL→PU stored order becomes PU→PU→DEL).
                  // Within the same date, pickups sort before deliveries.
                  const stops = isMultiStop
                    ? [...rawStops].sort((a, b) => {
                        const da = a.date || ''
                        const db = b.date || ''
                        if (da !== db) return da < db ? -1 : 1
                        if (a.type === 'pickup'   && b.type === 'delivery') return -1
                        if (a.type === 'delivery' && b.type === 'pickup')   return  1
                        return 0
                      })
                    : rawStops

                  if (isMultiStop) {
                    return stops.map((stop, si) => {
                      const isFirst = si === 0
                      const isLast  = si === stops.length - 1
                      const isPU    = stop.type === 'pickup'
                      return (
                        <tr key={`${l.id}-s${si}`} style={si > 0 ? { fontSize: 12, color: '#4B5563' } : {}}>
                          <td style={{ color: isFirst ? undefined : '#9CA3AF', fontSize: isFirst ? undefined : 11 }}>
                            {isFirst ? loadNumCell : '└'}
                          </td>
                          <td>{isPU ? (stop.date || '—') : ''}</td>
                          <td>{isPU ? cityState(stop.location) : ''}</td>
                          <td>{!isPU ? (stop.date || '—') : ''}</td>
                          <td>{!isPU ? cityState(stop.location) : ''}</td>
                          {!isFlatRate && <>
                            <td>{isFirst ? (isPerMile ? (pay.miles || l.total_miles || '—') : (l.total_miles || '—')) : ''}</td>
                            <td>{isFirst ? (emptyMi || '—') : ''}</td>
                            <td>{isFirst ? rateCell : ''}</td>
                            <td className="inv-amount">{isLast ? (pay.amount ? fmt(pay.amount) : '—') : ''}</td>
                          </>}
                        </tr>
                      )
                    })
                  }

                  // Standard single pickup → single delivery
                  return [(
                    <tr key={l.id}>
                      <td>{loadNumCell}</td>
                      <td>{l.pickup_date  || l.date || '—'}</td>
                      <td>{cityState(l.pickup_location)}</td>
                      <td>{l.delivery_date || '—'}</td>
                      <td>{cityState(l.delivery_location)}</td>
                      {!isFlatRate && <>
                        <td>{isPerMile ? (pay.miles || l.total_miles || '—') : (l.total_miles || '—')}</td>
                        <td>{emptyMi || '—'}</td>
                        <td>{rateCell}</td>
                        <td className="inv-amount">{pay.amount ? fmt(pay.amount) : '—'}</td>
                      </>}
                    </tr>
                  )]
                })}
              </tbody>
              <tfoot>
                <tr>
                  <td colSpan={isFlatRate ? 4 : 8} className="inv-total-label" style={{ fontWeight: 600 }}>
                    {isFlatRate ? 'Weekly Flat Rate' : (teamInfo?.d1Additions ? 'Combined Load Total (Both Drivers)' : 'Sub-Total')}
                  </td>
                  <td className="inv-amount" style={{ fontWeight: 700 }}>{fmt(loadTotal)}</td>
                </tr>
              </tfoot>
            </table>

            {/* ── Team paystub: full two-driver breakdown ── */}
            {teamInfo?.d1Additions ? (
              <div style={{ marginTop: 12 }}>
                {/* Combined sub-total reminder */}
                <div style={{ display: 'flex', justifyContent: 'space-between', padding: '6px 0', borderTop: '2px solid #E5E7EB', fontSize: 13, color: '#6B7280', marginBottom: 10 }}>
                  <span>Combined Load Total</span>
                  <span style={{ fontWeight: 600 }}>{fmt(loadTotal)}</span>
                </div>

                {/* Two-column driver breakdown */}
                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 16 }}>
                  {[
                    { name: teamInfo.driver1, pct: teamInfo.splitPct,       loadShare: teamInfo.d1LoadTotal, adds: teamInfo.d1Additions, deds: teamInfo.d1Deductions, net: teamInfo.d1GrandTotal },
                    { name: teamInfo.driver2, pct: 100 - teamInfo.splitPct, loadShare: teamInfo.d2LoadTotal, adds: teamInfo.d2Additions, deds: teamInfo.d2Deductions, net: teamInfo.d2GrandTotal },
                  ].map((drv, di) => (
                    <div key={di} style={{ border: '1px solid #E5E7EB', borderRadius: 8, padding: '10px 12px', background: di === 0 ? '#F9FAFB' : '#F0F9FF' }}>
                      <div style={{ fontWeight: 700, fontSize: 13, marginBottom: 8, borderBottom: '1px solid #E5E7EB', paddingBottom: 6 }}>
                        {drv.name}
                        <span style={{ marginLeft: 6, background: di === 0 ? '#D1FAE5' : '#BAE6FD', color: di === 0 ? '#065F46' : '#0369A1', fontSize: 10, fontWeight: 700, padding: '1px 5px', borderRadius: 4 }}>{drv.pct}%</span>
                      </div>

                      {/* Load share line */}
                      <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12, marginBottom: 4 }}>
                        <span style={{ color: '#6B7280' }}>Load Share ({drv.pct}%)</span>
                        <span style={{ fontWeight: 600 }}>{fmt(drv.loadShare)}</span>
                      </div>

                      {/* Additions */}
                      {drv.adds.length > 0 && (
                        <div style={{ marginTop: 6, marginBottom: 2 }}>
                          <div style={{ fontSize: 10, fontWeight: 700, color: '#059669', textTransform: 'uppercase', letterSpacing: '0.05em', marginBottom: 2 }}>Additions</div>
                          {drv.adds.map((a, i) => (
                            <div key={i} style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12, gap: 4 }}>
                              <span style={{ flex: 1 }}>{a.label}</span>
                              {a.balance ? <span style={{ color: '#6B7280', fontSize: 11 }}>{a.balance}</span> : null}
                              <span style={{ color: '#059669' }}>+{fmt(a.amount || 0)}</span>
                            </div>
                          ))}
                          <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 11, color: '#059669', fontWeight: 600, borderTop: '1px solid #D1FAE5', marginTop: 3, paddingTop: 2 }}>
                            <span>Total Additions</span>
                            <span>+{fmt(drv.adds.reduce((s, a) => s + (Number(a.amount) || 0), 0))}</span>
                          </div>
                        </div>
                      )}

                      {/* Deductions */}
                      {drv.deds.length > 0 && (
                        <div style={{ marginTop: 6, marginBottom: 2 }}>
                          <div style={{ fontSize: 10, fontWeight: 700, color: '#DC2626', textTransform: 'uppercase', letterSpacing: '0.05em', marginBottom: 2 }}>Deductions</div>
                          {drv.deds.map((d, i) => (
                            <div key={i} style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12, gap: 4 }}>
                              <span style={{ flex: 1 }}>{d.label}</span>
                              {d.balance ? <span style={{ color: '#6B7280', fontSize: 11 }}>{d.balance}</span> : null}
                              <span style={{ color: '#DC2626' }}>-{fmt(d.amount || 0)}</span>
                            </div>
                          ))}
                          <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 11, color: '#DC2626', fontWeight: 600, borderTop: '1px solid #FEE2E2', marginTop: 3, paddingTop: 2 }}>
                            <span>Total Deductions</span>
                            <span>-{fmt(drv.deds.reduce((s, d) => s + (Number(d.amount) || 0), 0))}</span>
                          </div>
                        </div>
                      )}

                      {/* Net total */}
                      <div style={{ display: 'flex', justifyContent: 'space-between', fontWeight: 700, fontSize: 14, marginTop: 10, paddingTop: 6, borderTop: '2px solid #E5E7EB' }}>
                        <span>NET PAY</span>
                        <span>{fmt(drv.net)} USD</span>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            ) : (
              <>
                {/* Solo / history paystub layout */}
                {additions.length > 0 && (
                  <div className="paystub-adddeds">
                    <div className="paystub-addded-title" style={{ color: '#111827' }}>Additions</div>
                    {additions.map((a, i) => (
                      <div key={i} className="paystub-addded-row">
                        <span>{a.label}</span>
                        <span className="paystub-addded-balance">{a.balance || ''}</span>
                        <span className="paystub-addded-amount">{fmt(a.amount || 0)}</span>
                      </div>
                    ))}
                  </div>
                )}

                {deductions.length > 0 && (
                  <div className="paystub-adddeds">
                    <div className="paystub-addded-title" style={{ color: '#111827' }}>Deductions</div>
                    {isOO && commissionPct && (
                      <div className="paystub-commission-note">Commission rate: {commissionPct}% of ${fmt(loadTotal)}</div>
                    )}
                    {deductions.map((d, i) => (
                      <div key={i} className="paystub-addded-row">
                        <span>{d.label}</span>
                        <span className="paystub-addded-balance">{d.balance || ''}</span>
                        <span className="paystub-addded-amount" style={{ color: '#DC2626' }}>-{fmt(d.amount || 0)}</span>
                      </div>
                    ))}
                  </div>
                )}

                <div className="paystub-grand-print">
                  <span>Net Pay{teamInfo ? ` — ${driver.name} (${teamInfo.splitPct}% share)` : ''}</span>
                  <span>{fmt(grandTotal)} USD</span>
                </div>
                {teamInfo && (
                  <div style={{ fontSize: 12, color: '#6B7280', marginTop: 4, textAlign: 'right' }}>
                    Team paystub — combined total includes partner's portion
                  </div>
                )}
              </>
            )}

            {/* Fuel Transactions Reference */}
            {fuelText && (
              <div className="paystub-fuel-section">
                <div className="paystub-fuel-title">⛽ Fuel Transactions — Reference</div>
                <div className="paystub-fuel-text">{fuelText}</div>
              </div>
            )}

          </div>
        </div>

        <div className="modal-footer no-print">
          <button className="btn btn-ghost" onClick={onClose}>Close</button>
          <button className="btn btn-ghost" onClick={handlePrint}>🖨 Print / Save PDF</button>
          {isHistory && onEdit && (
            <button className="btn btn-ghost" onClick={onEdit}>✏ Edit Paystub</button>
          )}
          {isHistory && onVoid && (
            <button
              className="btn btn-ghost"
              style={{ color: '#DC2626' }}
              onClick={onVoid}
              disabled={!!voidingId}
            >
              {voidingId ? 'Voiding…' : '✕ Void Paystub'}
            </button>
          )}
          {!isHistory && onMarkPaid && (
            <button className="btn btn-primary" onClick={handleMarkPaid} disabled={saving}>
              {saving ? 'Saving…' : isEdit ? '✓ Save Changes' : teamInfo ? '✓ Save Both Paystubs' : '✓ Mark as Paid'}
            </button>
          )}
          {isHistory && !onEdit && !onVoid && (
            <span style={{ fontSize: 12, color: '#9CA3AF', alignSelf: 'center' }}>Historical paystub — already paid</span>
          )}
        </div>
      </div>
    </div>
  )
}
