const crypto = require('crypto');
const db = require('../db');

const PRODUCT_STATUSES = ['draft', 'published', 'archived'];
const PRODUCT_PAGE_SIZE = 25;
const MAX_IMAGES = 8;

const PRODUCT_COLUMNS = [
  'p.id',
  'p.name',
  'p.slug',
  'p.sku',
  'p.category_id',
  'c.name as category_name',
  'p.brand',
  'p.country_of_origin',
  'p.description',
  'p.specs',
  'p.price_tzs',
  'p.cost_price_tzs',
  'p.request_quotation',
  'p.quantity_in_stock',
  'p.low_stock_at',
  'p.is_published',
  'p.is_featured',
  'p.is_archived',
  'p.created_at',
  'p.updated_at',
];

function productQuery() {
  return db('products as p').join('product_categories as c', 'c.id', 'p.category_id');
}

// A product is archived, live (published) or a draft; never two at once.
function statusOf(row) {
  if (row.is_archived) return 'archived';
  return row.is_published ? 'published' : 'draft';
}

// Derived, never stored: sales and restocks change the quantity, so this is always right.
function stockStatusOf(quantity, lowAt) {
  if (quantity <= 0) return 'out_of_stock';
  return quantity <= lowAt ? 'low_stock' : 'in_stock';
}

function toPublicProduct(row, images = []) {
  return {
    id: row.id,
    name: row.name,
    slug: row.slug,
    sku: row.sku,
    categoryId: row.category_id,
    categoryName: row.category_name,
    brand: row.brand ?? '',
    countryOfOrigin: row.country_of_origin ?? '',
    description: row.description,
    specs: Array.isArray(row.specs) ? row.specs : [],
    priceTzs: row.price_tzs === null ? null : Number(row.price_tzs),
    // Staff-only: this API is behind the office login. The public shop must never select it.
    costPriceTzs: row.cost_price_tzs === null ? null : Number(row.cost_price_tzs),
    requestQuotation: row.request_quotation,
    quantityInStock: row.quantity_in_stock,
    lowStockAt: row.low_stock_at,
    stockStatus: stockStatusOf(row.quantity_in_stock, row.low_stock_at),
    status: statusOf(row),
    isPublished: row.is_published,
    isFeatured: row.is_featured,
    isArchived: row.is_archived,
    images: images.map((image) => ({
      id: image.id,
      url: image.url,
      sortOrder: image.sort_order,
      isMain: image.is_main,
    })),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

async function withImages(rows) {
  if (rows.length === 0) return [];
  const images = await db('product_images')
    .whereIn(
      'product_id',
      rows.map((row) => row.id),
    )
    .orderBy([{ column: 'sort_order' }, { column: 'created_at' }]);
  const byProduct = new Map();
  for (const image of images) {
    if (!byProduct.has(image.product_id)) byProduct.set(image.product_id, []);
    byProduct.get(image.product_id).push(image);
  }
  return rows.map((row) => toPublicProduct(row, byProduct.get(row.id) ?? []));
}

function slugify(name) {
  return (
    name
      .toLowerCase()
      .normalize('NFKD')
      .replace(/[̀-ͯ]/g, '')
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 80) || 'product'
  );
}

// First free slug: "name", then "name-2", "name-3"...
async function uniqueSlug(name) {
  const base = slugify(name);
  const taken = new Set(
    (await db('products').where('slug', 'like', `${base}%`).select('slug')).map((row) => row.slug),
  );
  if (!taken.has(base)) return base;
  for (let n = 2; ; n += 1) {
    if (!taken.has(`${base}-${n}`)) return `${base}-${n}`;
  }
}

// "PSP-IMA-48213": the category's first three letters and five digits.
async function generateSku(categoryId) {
  const category = await db('product_categories').where({ id: categoryId }).first('slug');
  const prefix = (category?.slug || 'gen').replace(/[^a-z]/g, '').slice(0, 3).toUpperCase() || 'GEN';
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const sku = `PSP-${prefix}-${String(crypto.randomInt(0, 100000)).padStart(5, '0')}`;
    if (!(await db('products').where({ sku }).first('id'))) return sku;
  }
  throw new Error('Could not generate a unique SKU');
}

async function listCategories() {
  const rows = await db('product_categories').orderBy('sort_order').select('id', 'name', 'slug');
  return rows.map((row) => ({ id: row.id, name: row.name, slug: row.slug }));
}

async function categoryExists(id) {
  return Boolean(await db('product_categories').where({ id }).first('id'));
}

// The condition the public shop will use (M5.4): published and not archived.
function onlyLive(query) {
  return query.where('p.is_published', true).where('p.is_archived', false);
}

function escapeLike(value) {
  return value.replace(/[\\%_]/g, '\\$&');
}

const STOCK_FILTERS = ['in_stock', 'low_stock', 'out_of_stock'];

const STOCK_CONDITIONS = {
  out_of_stock: 'p.quantity_in_stock <= 0',
  low_stock: 'p.quantity_in_stock > 0 and p.quantity_in_stock <= p.low_stock_at',
  in_stock: 'p.quantity_in_stock > p.low_stock_at',
};

// Search by name, SKU or brand, filter by category, status and stock level, paged.
// `total` counts every match, not just the page. `counts` is how many products
// each stock tab would show with the same search, category and status filters.
async function listProducts({ q, categoryId, status, stock, page = 1, limit = PRODUCT_PAGE_SIZE }) {
  const filters = (query, { withStock = true } = {}) => {
    if (q) {
      const like = `%${escapeLike(q)}%`;
      query.where((b) =>
        b.whereILike('p.name', like).orWhereILike('p.sku', like).orWhereILike('p.brand', like),
      );
    }
    if (categoryId) query.where('p.category_id', categoryId);
    if (status === 'archived') query.where('p.is_archived', true);
    if (status === 'published') onlyLive(query);
    if (status === 'draft') query.where({ 'p.is_published': false, 'p.is_archived': false });
    if (withStock && stock) query.whereRaw(STOCK_CONDITIONS[stock]);
    return query;
  };

  const [rows, [{ count }], [counts]] = await Promise.all([
    filters(productQuery())
      .orderBy([{ column: 'p.created_at', order: 'desc' }, { column: 'p.id' }])
      .limit(limit)
      .offset((page - 1) * limit)
      .select(PRODUCT_COLUMNS),
    filters(productQuery()).count('* as count'),
    filters(productQuery(), { withStock: false }).select(
      db.raw('count(*) as all_count'),
      db.raw(`count(*) filter (where ${STOCK_CONDITIONS.in_stock}) as in_stock`),
      db.raw(`count(*) filter (where ${STOCK_CONDITIONS.low_stock}) as low_stock`),
      db.raw(`count(*) filter (where ${STOCK_CONDITIONS.out_of_stock}) as out_of_stock`),
    ),
  ]);

  return {
    total: Number(count),
    page,
    pageSize: limit,
    counts: {
      all: Number(counts.all_count),
      in_stock: Number(counts.in_stock),
      low_stock: Number(counts.low_stock),
      out_of_stock: Number(counts.out_of_stock),
    },
    products: await withImages(rows),
  };
}

async function findProduct(id) {
  const row = await productQuery().where('p.id', id).first(PRODUCT_COLUMNS);
  return row ? (await withImages([row]))[0] : null;
}

const UNIQUE_VIOLATION = '23505';

function columnsFrom(values) {
  const map = {
    name: 'name',
    sku: 'sku',
    categoryId: 'category_id',
    brand: 'brand',
    countryOfOrigin: 'country_of_origin',
    description: 'description',
    priceTzs: 'price_tzs',
    costPriceTzs: 'cost_price_tzs',
    requestQuotation: 'request_quotation',
    quantityInStock: 'quantity_in_stock',
    lowStockAt: 'low_stock_at',
    isPublished: 'is_published',
    isFeatured: 'is_featured',
    isArchived: 'is_archived',
  };
  const columns = {};
  for (const [key, column] of Object.entries(map)) {
    if (key in values) columns[column] = values[key];
  }
  if ('specs' in values) columns.specs = JSON.stringify(values.specs);
  return columns;
}

// Returns { product } or { error: 'sku_taken' }. The slug comes from the name;
// a race on it retries with the next free one. An empty SKU is generated.
async function createProduct({ values, createdBy }) {
  const sku = values.sku || (await generateSku(values.categoryId));
  if (await db('products').where({ sku }).first('id')) return { error: 'sku_taken' };

  for (let attempt = 0; attempt < 3; attempt += 1) {
    const slug = await uniqueSlug(values.name);
    try {
      const [row] = await db('products')
        .insert({
          ...columnsFrom({ description: '', ...values }),
          sku,
          slug,
          created_by: createdBy,
        })
        .returning('id');
      return { product: await findProduct(row.id) };
    } catch (err) {
      if (err.code !== UNIQUE_VIOLATION) throw err;
      if (String(err.constraint).includes('sku')) return { error: 'sku_taken' };
      // Otherwise the slug was taken by a parallel request: try the next one.
    }
  }
  throw new Error('Could not allocate a unique product slug');
}

// Saves many products in one transaction: all of them or none. `valuesList` has
// already been validated. SKUs that are blank are generated; slugs come from the
// names and never repeat within the batch. Returns
// { products: [{ id, sku, name, categoryName, priceTzs, requestQuotation, quantityInStock }] }
// or { error: 'sku_taken', skus } when a SKU is already in use.
async function importProducts(valuesList, createdBy) {
  const given = valuesList.map((values) => values.sku).filter(Boolean);
  if (given.length) {
    const taken = await db('products').whereIn('sku', given).pluck('sku');
    if (taken.length) return { error: 'sku_taken', skus: taken };
  }
  try {
    const products = await db.transaction(async (trx) => {
      const usedSlugs = new Set();
      const usedSkus = new Set(given);
      const created = [];
      for (const values of valuesList) {
        let sku = values.sku;
        while (!sku || (!values.sku && usedSkus.has(sku))) sku = await generateSku(values.categoryId);
        usedSkus.add(sku);
        const base = slugify(values.name);
        const taken = new Set(
          (await trx('products').where('slug', 'like', `${base}%`).select('slug')).map((row) => row.slug),
        );
        let slug = base;
        for (let n = 2; taken.has(slug) || usedSlugs.has(slug); n += 1) slug = `${base}-${n}`;
        usedSlugs.add(slug);
        const [row] = await trx('products')
          .insert({ ...columnsFrom({ description: '', ...values }), sku, slug, created_by: createdBy })
          .returning('id');
        created.push({
          id: row.id,
          sku,
          name: values.name,
          categoryId: values.categoryId,
          priceTzs: values.priceTzs ?? null,
          requestQuotation: Boolean(values.requestQuotation),
          quantityInStock: values.quantityInStock ?? 0,
        });
      }
      return created;
    });
    const ids = [...new Set(products.map((product) => product.categoryId))];
    const names = new Map(
      (await db('product_categories').whereIn('id', ids).select('id', 'name')).map((row) => [row.id, row.name]),
    );
    return {
      products: products.map(({ categoryId, ...product }) => ({
        ...product,
        categoryName: names.get(categoryId) ?? '',
      })),
    };
  } catch (err) {
    if (err.code === UNIQUE_VIOLATION && String(err.constraint).includes('sku')) return { error: 'sku_taken', skus: [] };
    throw err;
  }
}

// `changes` holds only the fields to change. Returns { product }, null when the
// product does not exist, or { error: 'sku_taken' }. The slug never changes, so
// shop links stay stable. Archiving also unpublishes.
async function updateProduct(id, changes) {
  const current = await db('products').where({ id }).first();
  if (!current) return null;

  const update = columnsFrom(changes);
  if (changes.isArchived) update.is_published = false;

  if (update.sku && update.sku !== current.sku && (await db('products').where({ sku: update.sku }).first('id'))) {
    return { error: 'sku_taken' };
  }

  try {
    await db('products')
      .where({ id })
      .update({ ...update, updated_at: db.fn.now() });
  } catch (err) {
    if (err.code === UNIQUE_VIOLATION) return { error: 'sku_taken' };
    throw err;
  }
  return { product: await findProduct(id) };
}

// ---------- Images ----------

// Writes the rows for already-stored files. Returns { images } or
// { error: 'too_many' } when the product would pass MAX_IMAGES.
async function addImages(productId, urls) {
  return db.transaction(async (trx) => {
    // Locks the product row so two uploads cannot both slip under the limit.
    await trx('products').where({ id: productId }).forUpdate().first('id');
    const existing = await trx('product_images').where({ product_id: productId }).orderBy('sort_order');
    if (existing.length + urls.length > MAX_IMAGES) return { error: 'too_many' };

    const start = existing.length ? Math.max(...existing.map((image) => image.sort_order)) + 1 : 0;
    const rows = await trx('product_images')
      .insert(
        urls.map((url, index) => ({
          product_id: productId,
          url,
          sort_order: start + index,
          is_main: existing.length === 0 && index === 0,
        })),
      )
      .returning('*');
    return { images: rows };
  });
}

async function countImages(productId) {
  const [{ count }] = await db('product_images').where({ product_id: productId }).count('* as count');
  return Number(count);
}

// The first image by sort order is always the main one.
async function normalizeImages(productId, trx = db) {
  const images = await trx('product_images').where({ product_id: productId }).orderBy('sort_order').orderBy('created_at');
  for (const [index, image] of images.entries()) {
    if (image.sort_order !== index || image.is_main !== (index === 0)) {
      await trx('product_images')
        .where({ id: image.id })
        .update({ sort_order: index, is_main: index === 0, updated_at: db.fn.now() });
    }
  }
}

// Returns the removed row (so the caller can delete the file) or null.
async function removeImage(productId, imageId) {
  return db.transaction(async (trx) => {
    const image = await trx('product_images').where({ id: imageId, product_id: productId }).first();
    if (!image) return null;
    await trx('product_images').where({ id: imageId }).del();
    await normalizeImages(productId, trx);
    return image;
  });
}

// Puts many drafts live at once. Archived products and products with neither a
// price nor "Request quotation" are skipped. Returns
// { published: [{ id, sku, name }], skipped: [{ id, sku, name, reason }] }.
async function publishProducts(ids) {
  const rows = await db('products')
    .whereIn('id', ids)
    .select('id', 'sku', 'name', 'price_tzs', 'request_quotation', 'is_published', 'is_archived');
  const published = [];
  const skipped = [];
  const toPublish = [];
  for (const row of rows) {
    const item = { id: row.id, sku: row.sku, name: row.name };
    if (row.is_archived) skipped.push({ ...item, reason: 'Archived. Restore it first.' });
    else if (!row.request_quotation && row.price_tzs === null) skipped.push({ ...item, reason: 'Needs a price.' });
    else if (row.is_published) continue;
    else {
      toPublish.push(row.id);
      published.push(item);
    }
  }
  if (toPublish.length) {
    await db('products').whereIn('id', toPublish).update({ is_published: true, updated_at: db.fn.now() });
  }
  return { published, skipped };
}

// `orderedIds` must be exactly the product's image ids. Returns false otherwise.
async function reorderImages(productId, orderedIds) {
  return db.transaction(async (trx) => {
    const images = await trx('product_images').where({ product_id: productId });
    const known = new Set(images.map((image) => image.id));
    if (orderedIds.length !== known.size || !orderedIds.every((id) => known.has(id)) || new Set(orderedIds).size !== known.size) {
      return false;
    }
    for (const [index, id] of orderedIds.entries()) {
      await trx('product_images')
        .where({ id })
        .update({ sort_order: index, is_main: index === 0, updated_at: db.fn.now() });
    }
    return true;
  });
}

module.exports = {
  PRODUCT_STATUSES,
  STOCK_FILTERS,
  PRODUCT_PAGE_SIZE,
  MAX_IMAGES,
  listCategories,
  categoryExists,
  listProducts,
  findProduct,
  createProduct,
  importProducts,
  publishProducts,
  updateProduct,
  addImages,
  countImages,
  removeImage,
  reorderImages,
  onlyLive,
};
