import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'
import ProductImport from './ProductImport'

vi.mock('../../auth/AuthProvider', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../auth/AuthProvider')>()),
  usePermission: () => true,
}))

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

function json(status: number, body: unknown) {
  return new Response(JSON.stringify(body), { status })
}

function renderPage() {
  return render(
    <MemoryRouter>
      <ProductImport />
    </MemoryRouter>,
  )
}

const xlsx = (name = 'products.xlsx', size = 100) =>
  new File([new Uint8Array(size)], name, { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' })

function pick(file: File) {
  fireEvent.change(screen.getByLabelText(/Excel file/), { target: { files: [file] } })
}

describe('ProductImport', () => {
  it('links the template and refuses non-xlsx files before uploading', () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    renderPage()
    expect(screen.getByRole('link', { name: 'Download Excel template' }).getAttribute('href')).toContain(
      '/api/office/products/import-template',
    )
    pick(xlsx('products.csv'))
    expect(screen.getByRole('alert').textContent).toMatch(/\.xlsx/)
    expect((screen.getByRole('button', { name: 'Import products' }) as HTMLButtonElement).disabled).toBe(true)
    pick(xlsx('big.xlsx', 2 * 1024 * 1024 + 1))
    expect(screen.getByRole('alert').textContent).toMatch(/2 MB/)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('uploads the file and lists the imported drafts', async () => {
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      expect(init?.method).toBe('POST')
      expect((init?.body as FormData).get('file')).toBeInstanceOf(File)
      return json(201, {
        success: true,
        data: { imported: 2, products: [{ id: 'p1', sku: 'PSP-IMA-00001', name: 'X-ray' }, { id: 'p2', sku: 'D-1', name: 'Chair' }] },
      })
    })
    vi.stubGlobal('fetch', fetchMock)
    renderPage()
    pick(xlsx())
    fireEvent.click(screen.getByRole('button', { name: 'Import products' }))
    await waitFor(() => expect(screen.getByText('2 products imported')).toBeTruthy())
    expect(screen.getByRole('link', { name: 'X-ray' }).getAttribute('href')).toBe('/office/products/p1')
  })

  it('shows each row to fix when the server refuses the file', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        json(400, {
          success: false,
          error: {
            message: 'Nothing was saved. Fix 2 rows and upload the file again.',
            code: 'IMPORT_INVALID',
            details: {
              rows: [
                { row: 3, name: '', errors: { name: 'Enter the product name.' } },
                { row: 5, name: 'Chair', errors: { categoryId: '"Toys" is not a PSP category.', priceTzs: 'Enter a price.' } },
              ],
              total: 2,
            },
          },
        }),
      ),
    )
    renderPage()
    pick(xlsx())
    fireEvent.click(screen.getByRole('button', { name: 'Import products' }))
    await waitFor(() => expect(screen.getByText('Nothing was imported')).toBeTruthy())
    expect(screen.getByText(/Fix 2 rows/)).toBeTruthy()
    expect(screen.getByText('"Toys" is not a PSP category.')).toBeTruthy()
    expect(screen.getByText('Category:')).toBeTruthy()
  })
})
