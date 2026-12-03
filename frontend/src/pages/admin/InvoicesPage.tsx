import { useState } from 'react'
import { Link } from 'react-router'
import { EmptyState, Loadable, Notice, PageHeader } from '../../components/ui'
import { api } from '../../lib/api'
import { formatMoney, openFetchedLink } from '../../lib/billing'
import { messageOf } from '../../lib/errors'
import { formatDate } from '../../lib/format'
import type { Invoice } from '../../lib/types'
import { useResource } from '../../lib/useResource'

export function InvoicesPage() {
  const invoices = useResource<Invoice[]>('invoices', async (signal) => (await api<{ invoices: Invoice[] }>('/auth/billing/invoices', { signal })).invoices)
  const [message, setMessage] = useState<string | null>(null)

  const download = async (invoice: Invoice) => {
    setMessage(null)
    try {
      // A fresh link each time: the provider's invoice links expire within an hour.
      const opened = await openFetchedLink(
        async () => (await api<{ url: string | null }>(`/auth/billing/invoices/${encodeURIComponent(invoice.id)}/pdf`)).url,
      )
      if (!opened) setMessage('Invoice PDFs are not available in simulated billing mode.')
    } catch (err) {
      setMessage(messageOf(err))
    }
  }

  return (
    <>
      <p className="breadcrumb">
        <Link to="/admin/plan">Plan</Link>
      </p>
      <PageHeader title="Invoices">Payments for your company’s plan, newest first.</PageHeader>
      {message ? <Notice kind="info">{message}</Notice> : null}
      <Loadable loading={invoices.loading && !invoices.data} error={invoices.data ? null : invoices.error} onRetry={() => void invoices.reload()}>
        {invoices.data?.length ? (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th scope="col">Date</th>
                  <th scope="col">Number</th>
                  <th scope="col">Amount</th>
                  <th scope="col">Tax</th>
                  <th scope="col">Status</th>
                  <th scope="col">
                    <span className="visually-hidden">Actions</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {invoices.data.map((invoice) => (
                  <tr key={invoice.id}>
                    <td>{formatDate(invoice.billed_at)}</td>
                    <td>{invoice.invoice_number ?? '—'}</td>
                    <td>{formatMoney(invoice.total, invoice.currency_code)}</td>
                    <td>{formatMoney(invoice.tax, invoice.currency_code)}</td>
                    <td>{invoice.status === 'completed' ? 'Paid' : invoice.status}</td>
                    <td className="table__actions">
                      <button type="button" className="button button--secondary button--small" onClick={() => void download(invoice)}>
                        Download PDF
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <EmptyState title="No invoices yet">
            <p>Invoices appear here after the first payment for a paid plan.</p>
          </EmptyState>
        )}
      </Loadable>
    </>
  )
}
