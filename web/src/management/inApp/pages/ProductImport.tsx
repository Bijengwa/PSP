import { useRef, useState, type DragEvent, type FormEvent, type ReactNode } from 'react'
import { Link } from 'react-router'
import { apiRequest, apiUrl } from '../../../api/client'
import '../../auth/auth.css'
import { usePermission } from '../../auth/AuthProvider'
import { PRODUCTS_PATH, TZS } from './ProductForm'

// Bulk product registration from an Excel file made from the PSP template.
// Every row is checked on the server; if any row has a problem nothing is saved
// and the rows to fix are listed here. Imported products are drafts: photos are
// added afterwards on each product's page, then the product is published.

const MAX_BYTES = 2 * 1024 * 1024

type RowProblem = { row: number; name: string; errors: Record<string, string> }
type ImportedProduct = {
  id: string
  sku: string
  name: string
  categoryName?: string
  priceTzs?: number | null
  requestQuotation?: boolean
  quantityInStock?: number
}
type ImportResult = { imported: number; products: ImportedProduct[] }
type PublishResult = {
  published: { id: string }[]
  skipped: { id: string; name: string; reason: string }[]
}
type PublishState =
  | { status: 'idle' }
  | { status: 'busy' }
  | { status: 'done'; published: Set<string>; skipped: Map<string, string> }
  | { status: 'error'; message: string }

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

function fileSize(bytes: number) {
  return bytes < 1024 * 1024 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

function priceText(product: ImportedProduct) {
  if (product.requestQuotation) return 'On quotation'
  if (product.priceTzs === null || product.priceTzs === undefined) return '-'
  return `TZS ${TZS.format(product.priceTzs)}`
}

function Svg({ children, size = 20 }: { children: ReactNode; size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {children}
    </svg>
  )
}

const SheetIcon = ({ size }: { size?: number }) => (
  <Svg size={size}>
    <path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z" />
    <path d="M14 3v5h5M9 12h6M9 16h6M12 12v4" />
  </Svg>
)
const DownloadIcon = () => (
  <Svg>
    <path d="M12 4v11M7.5 10.5L12 15l4.5-4.5M5 19h14" />
  </Svg>
)
const UploadIcon = () => (
  <Svg size={28}>
    <path d="M12 16V5M7.5 9.5L12 5l4.5 4.5M5 19h14" />
  </Svg>
)
const CloseIcon = () => (
  <Svg size={18}>
    <path d="M6 6l12 12M18 6L6 18" />
  </Svg>
)
const CheckIcon = () => (
  <Svg>
    <path d="M5 12.5l4.5 4.5L19 7.5" />
  </Svg>
)
const AlertIcon = () => (
  <Svg>
    <circle cx="12" cy="12" r="9" />
    <path d="M12 7.5v5.5M12 16.5v.01" />
  </Svg>
)

export default function ProductImport() {
  const canCreate = usePermission('products.create')
  const canPublish = usePermission('products.edit')
  const [publish, setPublish] = useState<PublishState>({ status: 'idle' })
  const input = useRef<HTMLInputElement>(null)
  const [file, setFile] = useState<File | null>(null)
  const [pickError, setPickError] = useState<string | null>(null)
  const [dragging, setDragging] = useState(false)
  const [state, setState] = useState<State>({ status: 'idle' })
  const uploading = state.status === 'uploading'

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

  function clearFile() {
    setFile(null)
    setPickError(null)
    if (input.current) input.current.value = ''
  }

  function startOver() {
    clearFile()
    setState({ status: 'idle' })
    setPublish({ status: 'idle' })
  }

  async function publishAll(products: ImportedProduct[]) {
    setPublish({ status: 'busy' })
    const result = await apiRequest<PublishResult>('/api/office/products/publish', {
      method: 'POST',
      body: { ids: products.map((product) => product.id) },
    })
    if (result.ok) {
      setPublish({
        status: 'done',
        published: new Set(result.data.published.map((product) => product.id)),
        skipped: new Map(result.data.skipped.map((product) => [product.id, product.reason])),
      })
    } else {
      setPublish({ status: 'error', message: result.message })
    }
  }

  function onDrop(event: DragEvent<HTMLDivElement>) {
    event.preventDefault()
    setDragging(false)
    if (uploading) return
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
    setPublish({ status: 'idle' })
    const body = new FormData()
    body.append('file', file)
    const result = await apiRequest<ImportResult>(`/api/office/products/import`, { method: 'POST', body })
    if (result.ok) {
      setState({ status: 'done', result: result.data })
      clearFile()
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

  const templateHref = apiUrl('/api/office/products/import-template')

  return (
    <div className="office-import">
      <div className="office-product-head">
        <div className="office-product-heading">
          <h1 className="office-title">Import products</h1>
          <p className="office-lead">Add many products at once from one Excel file.</p>
        </div>
        <div className="office-product-actions">
          <Link className="button button-secondary" to={PRODUCTS_PATH}>
            Back to products
          </Link>
        </div>
      </div>

      <ol className="office-import-steps" aria-label="How importing works">
        <li>
          <span className="office-import-step-no" aria-hidden="true">1</span>
          <div>
            <h2>Get the template</h2>
            <p>The Category column has the PSP categories to pick from.</p>
            <a className="office-import-step-link" href={templateHref} download="psp-products-import.xlsx">
              <DownloadIcon />
              Download Excel template
            </a>
          </div>
        </li>
        <li>
          <span className="office-import-step-no" aria-hidden="true">2</span>
          <div>
            <h2>Fill one product per row</h2>
            <p>Name and Category are needed, plus a price or Request quotation = Yes.</p>
          </div>
        </li>
        <li>
          <span className="office-import-step-no" aria-hidden="true">3</span>
          <div>
            <h2>Upload and finish</h2>
            <p>Products are saved as drafts. Add photos to each one, then publish.</p>
          </div>
        </li>
      </ol>

      {state.status !== 'done' && (
        <form className="office-card office-import-upload" aria-labelledby="import-upload" onSubmit={(e) => void submit(e)}>
          <h2 id="import-upload">Upload your file</h2>

          {file ? (
            <div className="office-import-file">
              <span className="office-import-file-icon">
                <SheetIcon size={24} />
              </span>
              <div className="office-import-file-text">
                <span className="office-import-file-name">{file.name}</span>
                <span className="office-import-file-meta">{fileSize(file.size)} · Ready to import</span>
              </div>
              <button
                type="button"
                className="office-import-file-remove"
                onClick={clearFile}
                disabled={uploading}
                aria-label="Remove file"
              >
                <CloseIcon />
              </button>
            </div>
          ) : (
            <div
              className={`office-dropzone office-import-drop${dragging ? ' is-dragging' : ''}`}
              onDragOver={(event) => {
                event.preventDefault()
                setDragging(true)
              }}
              onDragLeave={() => setDragging(false)}
              onDrop={onDrop}
            >
              <span className="office-import-drop-icon">
                <UploadIcon />
              </span>
              <p className="office-dropzone-title">Drag your Excel file here</p>
              <p className="office-settings-hint">.xlsx only · up to 2 MB · up to 500 products</p>
              <button type="button" className="button button-secondary" onClick={() => input.current?.click()}>
                Choose Excel file
              </button>
            </div>
          )}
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

          <div className="office-error" role="alert" hidden={!pickError}>
            {pickError}
          </div>

          <div className="office-import-submit">
            <button type="submit" className="button button-primary" disabled={uploading || !file}>
              {uploading ? <span className="spinner" aria-hidden="true" /> : null}
              {uploading ? 'Importing…' : 'Import products'}
            </button>
          </div>
        </form>
      )}

      {state.status === 'done' && (
        <section className="office-card office-import-result" aria-labelledby="import-done">
          <div className="office-import-banner is-success" role="status">
            <span className="office-import-banner-icon">
              <CheckIcon />
            </span>
            <div>
              <h2 id="import-done">
                {state.result.imported === 1 ? '1 product imported' : `${state.result.imported} products imported`}
              </h2>
              <p>
                {publish.status === 'done'
                  ? `${publish.published.size} now live on the shop.${publish.skipped.size ? ` ${publish.skipped.size} could not be published.` : ''}`
                  : 'They are drafts, so customers cannot see them yet. Publish them to show them on the shop.'}
              </p>
            </div>
            <div className="office-import-banner-actions">
              <button type="button" className="button button-secondary" onClick={startOver}>
                Import another file
              </button>
              {canPublish && publish.status !== 'done' ? (
                <button
                  type="button"
                  className="button button-primary"
                  disabled={publish.status === 'busy'}
                  onClick={() => void publishAll(state.result.products)}
                >
                  {publish.status === 'busy' ? <span className="spinner" aria-hidden="true" /> : null}
                  {publish.status === 'busy' ? 'Publishing…' : 'Publish all to shop'}
                </button>
              ) : (
                <Link className="button button-primary" to={PRODUCTS_PATH}>
                  Go to products
                </Link>
              )}
            </div>
          </div>
          {publish.status === 'error' && (
            <div className="office-error office-import-publish-error" role="alert">
              {publish.message}
            </div>
          )}

          <div className="office-staff-table-wrap">
            <table className="office-staff-table office-import-table">
              <caption className="visually-hidden">Imported products</caption>
              <thead>
                <tr>
                  <th scope="col">#</th>
                  <th scope="col">Product</th>
                  <th scope="col">Category</th>
                  <th scope="col" className="is-num">
                    Price
                  </th>
                  <th scope="col" className="is-num">
                    Stock
                  </th>
                  <th scope="col">Status</th>
                  <th scope="col">
                    <span className="visually-hidden">Action</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {state.result.products.map((product, index) => (
                  <tr key={product.id}>
                    <td className="office-import-index">{index + 1}</td>
                    <td>
                      <Link className="office-staff-name" to={`${PRODUCTS_PATH}/${product.id}`}>
                        {product.name}
                      </Link>
                      <span className="office-staff-meta office-import-sku">{product.sku}</span>
                    </td>
                    <td>{product.categoryName || '-'}</td>
                    <td className="is-num">{priceText(product)}</td>
                    <td className="is-num">{product.quantityInStock ?? '-'}</td>
                    <td>
                      {publish.status === 'done' && publish.published.has(product.id) ? (
                        <span className="office-status office-status-published">Live</span>
                      ) : (
                        <span
                          className="office-status office-status-draft"
                          title={publish.status === 'done' ? publish.skipped.get(product.id) : undefined}
                        >
                          Draft
                        </span>
                      )}
                    </td>
                    <td className="is-action">
                      <Link className="button button-secondary office-import-row-action" to={`${PRODUCTS_PATH}/${product.id}`}>
                        Add photos
                      </Link>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {state.status === 'error' && (
        <section className="office-card office-import-result" aria-labelledby="import-errors">
          <div className="office-import-banner is-error" role="alert">
            <span className="office-import-banner-icon">
              <AlertIcon />
            </span>
            <div>
              <h2 id="import-errors">Nothing was imported</h2>
              <p>{state.message} Fix the rows below in your file, then upload it again.</p>
            </div>
          </div>
          {state.rows.length > 0 && (
            <div className="office-staff-table-wrap">
              <table className="office-staff-table office-import-table">
                <caption className="visually-hidden">Rows to fix</caption>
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
                      <td className="office-import-index">{row.row}</td>
                      <td>{row.name || '-'}</td>
                      <td>
                        <ul className="office-import-errors">
                          {Object.entries(row.errors).map(([field, message]) => (
                            <li key={field}>
                              <strong>{FIELD_LABELS[field] ?? field}:</strong> {message}
                            </li>
                          ))}
                        </ul>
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
    </div>
  )
}
