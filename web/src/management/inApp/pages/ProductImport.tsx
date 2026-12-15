import { useRef, useState, type DragEvent, type FormEvent } from 'react'
import { Link } from 'react-router'
import { apiRequest, apiUrl } from '../../../api/client'
import '../../auth/auth.css'
import { usePermission } from '../../auth/AuthProvider'
import { PRODUCTS_PATH } from './ProductForm'

// Bulk product registration from an Excel file made from the PSP template.
// Every row is checked on the server; if any row has a problem nothing is saved
// and the rows to fix are listed here. Imported products are drafts: photos are
// added afterwards on each product's page, then the product is published.

const MAX_BYTES = 2 * 1024 * 1024

type RowProblem = { row: number; name: string; errors: Record<string, string> }
type ImportResult = { imported: number; products: { id: string; sku: string; name: string }[] }

type State =
  | { status: 'idle' }
  | { status: 'uploading' }
  | { status: 'done'; result: ImportResult }
  | { status: 'error'; message: string; rows: RowProblem[]; total: number }

const FIELD_LABELS: Record<string, string> = {
  name: 'Name',
  categoryId: 'Category',
  sku: 'SKU',
  brand: 'Brand',
  countryOfOrigin: 'Country of origin',
  priceTzs: 'Price (TZS)',
  requestQuotation: 'Request quotation',
  costPriceTzs: 'Cost price (TZS)',
  quantityInStock: 'Quantity in stock',
  lowStockAt: 'Low stock alert',
  description: 'Description',
  specs: 'Specifications',
}

function rowsFrom(details: unknown): { rows: RowProblem[]; total: number } {
  const value = details as { rows?: unknown; total?: unknown } | undefined
  if (!value || !Array.isArray(value.rows)) return { rows: [], total: 0 }
  const rows = value.rows.filter(
    (row): row is RowProblem => typeof row === 'object' && row !== null && typeof (row as RowProblem).row === 'number',
  )
  return { rows, total: typeof value.total === 'number' ? value.total : rows.length }
}

export default function ProductImport() {
  const canCreate = usePermission('products.create')
  const input = useRef<HTMLInputElement>(null)
  const [file, setFile] = useState<File | null>(null)
  const [pickError, setPickError] = useState<string | null>(null)
  const [dragging, setDragging] = useState(false)
  const [state, setState] = useState<State>({ status: 'idle' })

  function choose(next: File | null) {
    setState({ status: 'idle' })
    setPickError(null)
    if (!next) return setFile(null)
    if (!/\.xlsx$/i.test(next.name)) {
      setFile(null)
      setPickError('Choose an Excel file that ends in .xlsx.')
    } else if (next.size > MAX_BYTES) {
      setFile(null)
      setPickError('The file must be 2 MB or smaller.')
    } else {
      setFile(next)
    }
  }

  function onDrop(event: DragEvent<HTMLDivElement>) {
    event.preventDefault()
    setDragging(false)
    if (event.dataTransfer.files.length > 1) {
      setFile(null)
      setPickError('Choose one Excel file at a time.')
      return
    }
    choose(event.dataTransfer.files[0] ?? null)
  }

  async function submit(event: FormEvent) {
    event.preventDefault()
    if (!file) {
      setPickError('Choose the Excel file to import.')
      return
    }
    setState({ status: 'uploading' })
    const body = new FormData()
    body.append('file', file)
    const result = await apiRequest<ImportResult>(`/api/office/products/import`, { method: 'POST', body })
    if (result.ok) {
      setState({ status: 'done', result: result.data })
      setFile(null)
      if (input.current) input.current.value = ''
    } else {
      setState({ status: 'error', message: result.message, ...rowsFrom(result.details) })
    }
  }

  if (!canCreate) {
    return (
      <>
        <h1 className="office-title">Import products</h1>
        <p className="office-lead">You need permission to add products to use this page.</p>
      </>
    )
  }

  return (
    <>
      <div className="office-product-head">
        <div className="office-product-heading">
          <h1 className="office-title">Import products from Excel</h1>
          <p className="office-lead">Register many products at once. Add their photos afterwards, then publish them.</p>
        </div>
        <div className="office-product-actions">
          <Link className="button button-secondary" to={PRODUCTS_PATH}>
            Back to products
          </Link>
        </div>
      </div>

      <section className="office-card" aria-labelledby="import-steps">
        <h2 id="import-steps">How it works</h2>
        <ol className="office-card-sub">
          <li>
            Download the Excel template below. Its Category column has a list of PSP categories.
          </li>
          <li>Fill one product per row. Name, Category and a price (or Request quotation = Yes) are needed.</li>
          <li>Upload the file. If any row has a mistake, nothing is saved and the rows to fix are listed.</li>
          <li>Products are saved as drafts. Open each one to add photos, then publish it.</li>
        </ol>
        <div className="office-product-actions">
          <a
            className="button button-secondary"
            href={apiUrl('/api/office/products/import-template')}
            download="psp-products-import.xlsx"
          >
            Download Excel template
          </a>
        </div>
      </section>

      <form className="office-card" aria-labelledby="import-upload" onSubmit={(event) => void submit(event)}>
        <h2 id="import-upload">Upload</h2>
        <div
          className={`office-dropzone${dragging ? ' is-dragging' : ''}`}
          onDragOver={(event) => {
            event.preventDefault()
            setDragging(true)
          }}
          onDragLeave={() => setDragging(false)}
          onDrop={onDrop}
        >
          <p className="office-dropzone-title">{file ? file.name : 'Drag your Excel file here'}</p>
          <p className="office-settings-hint">
            {file
              ? `${(file.size / 1024).toFixed(0)} KB. Ready to import.`
              : 'Excel file (.xlsx), up to 2 MB and 500 products'}
          </p>
          <button
            type="button"
            className="button button-secondary"
            onClick={() => input.current?.click()}
            disabled={state.status === 'uploading'}
          >
            {file ? 'Choose a different file' : 'Choose Excel file'}
          </button>
          <input
            id="import-file"
            ref={input}
            type="file"
            accept=".xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
            className="visually-hidden"
            tabIndex={-1}
            aria-label="Choose Excel file"
            onChange={(event) => choose(event.target.files?.[0] ?? null)}
          />
        </div>
        <div className="office-error" role="alert" hidden={!pickError}>
          {pickError}
        </div>
        <div className="office-product-actions">
          <button type="submit" className="button button-primary" disabled={state.status === 'uploading' || !file}>
            {state.status === 'uploading' ? <span className="spinner" aria-hidden="true" /> : null}
            {state.status === 'uploading' ? 'Importing…' : 'Import products'}
          </button>
        </div>
      </form>

      {state.status === 'done' && (
        <section className="office-card" aria-labelledby="import-done" role="status">
          <h2 id="import-done">
            {state.result.imported === 1 ? '1 product imported' : `${state.result.imported} products imported`}
          </h2>
          <p className="office-card-sub">They are drafts. Open each one to add photos, then publish it.</p>
          <ul>
            {state.result.products.map((product) => (
              <li key={product.id}>
                <Link to={`${PRODUCTS_PATH}/${product.id}`}>{product.name}</Link> ({product.sku})
              </li>
            ))}
          </ul>
        </section>
      )}

      {state.status === 'error' && (
        <section className="office-card" aria-labelledby="import-errors">
          <h2 id="import-errors">Nothing was imported</h2>
          <div className="office-error" role="alert">
            {state.message}
          </div>
          {state.rows.length > 0 && (
            <div className="office-staff-table-wrap">
              <table className="office-staff-table">
                <thead>
                  <tr>
                    <th scope="col">Row</th>
                    <th scope="col">Product</th>
                    <th scope="col">What to fix</th>
                  </tr>
                </thead>
                <tbody>
                  {state.rows.map((row) => (
                    <tr key={row.row}>
                      <td>{row.row}</td>
                      <td>{row.name || '-'}</td>
                      <td>
                        {Object.entries(row.errors).map(([field, message]) => (
                          <div key={field}>
                            <strong>{FIELD_LABELS[field] ?? field}:</strong> {message}
                          </div>
                        ))}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {state.total > state.rows.length && (
            <p className="office-card-sub">
              Showing the first {state.rows.length} of {state.total} rows to fix.
            </p>
          )}
        </section>
      )}
    </>
  )
}
