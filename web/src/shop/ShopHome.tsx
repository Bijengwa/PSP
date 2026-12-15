import { useEffect, useState, type ReactNode } from 'react'
import { Link } from 'react-router'
import { errorText, getProducts, imageSrc, useShopCategories, type ShopProduct } from './api'
import ProductCard, { ProductCardSkeleton } from './ProductCard'
import { IconArrow, IconCheck, IconDocument, IconImage, IconShield, IconTruck, IconWrench } from './Icons'
import PageMeta from './PageMeta'

const SERVICES: { icon: ReactNode; title: string; text: string }[] = [
  { icon: <IconCheck size={22} />, title: 'Live stock', text: 'Availability updates as we sell and restock' },
  { icon: <IconTruck size={22} />, title: 'Nationwide delivery', text: 'To hospitals and clinics in every region' },
  { icon: <IconWrench size={22} />, title: 'Installation and training', text: 'Our engineers set up and train your staff' },
  { icon: <IconShield size={22} />, title: 'Warranty and service', text: 'After-sales support on every device' },
]

const LATEST_COUNT = 8

// The newest live products, straight from the office catalogue.
function useLatestProducts() {
  const [attempt, setAttempt] = useState(0)
  const [answer, setAnswer] = useState<{ attempt: number; products: ShopProduct[]; error: string | null } | null>(null)

  useEffect(() => {
    const controller = new AbortController()
    getProducts({ q: '', category: '', sort: 'newest', page: 1 }, controller.signal).then(
      (result) =>
        setAnswer(
          result.ok
            ? { attempt, products: result.data.products.slice(0, LATEST_COUNT), error: null }
            : { attempt, products: [], error: errorText(result) },
        ),
      () => {}, // aborted
    )
    return () => controller.abort()
  }, [attempt])

  const current = answer?.attempt === attempt ? answer : null
  return {
    loading: current === null,
    products: current?.products ?? [],
    error: current?.error ?? null,
    retry: () => setAttempt((n) => n + 1),
  }
}

function LatestProducts({ latest }: { latest: ReturnType<typeof useLatestProducts> }) {
  if (latest.loading) {
    return (
      <ul className="shop-grid" aria-busy="true" aria-label="Loading products">
        {Array.from({ length: 4 }, (_, index) => (
          <li key={index}>
            <ProductCardSkeleton />
          </li>
        ))}
      </ul>
    )
  }
  if (latest.error) {
    return (
      <div className="shop-state shop-state-inline" role="alert">
        <p>{latest.error}</p>
        <button type="button" className="shop-button shop-button-secondary" onClick={latest.retry}>
          Try again
        </button>
      </div>
    )
  }
  if (latest.products.length === 0) {
    return (
      <div className="shop-state shop-state-inline">
        <p>Our online catalogue is being updated. Contact us for prices and availability.</p>
        <Link to="/#contact" className="shop-button shop-button-secondary">
          Contact us
        </Link>
      </div>
    )
  }
  return (
    <ul className="shop-grid">
      {latest.products.map((product) => (
        <li key={product.id}>
          <ProductCard product={product} />
        </li>
      ))}
    </ul>
  )
}

function HomeCategories() {
  const { loading, categories, error, retry } = useShopCategories()

  if (loading) {
    return (
      <ul className="shop-categories" aria-busy="true" aria-label="Loading categories">
        {Array.from({ length: 4 }, (_, index) => (
          <li key={index}>
            <span className="shop-category shop-category-skeleton" aria-hidden="true">
              <span className="shop-category-photo shop-skeleton-block" />
              <span className="shop-category-name">
                <span className="shop-skeleton-line" />
              </span>
            </span>
          </li>
        ))}
      </ul>
    )
  }

  if (error) {
    return (
      <div className="shop-state shop-state-inline" role="alert">
        <p>{error}</p>
        <button type="button" className="shop-button shop-button-secondary" onClick={retry}>
          Try again
        </button>
      </div>
    )
  }

  if (categories.length === 0) {
    return (
      <div className="shop-state shop-state-inline">
        <p>Our online catalogue is being updated. Contact us for prices and availability.</p>
        <Link to="/#contact" className="shop-button shop-button-secondary">
          Contact us
        </Link>
      </div>
    )
  }

  return (
    <ul className="shop-categories">
      {categories.map((category) => {
        const photo = category.imageUrl ? imageSrc(category.imageUrl) : null
        return (
          <li key={category.slug}>
            <Link to={`/products?category=${category.slug}`} className="shop-category">
              <span className="shop-category-photo">
                {photo ? (
                  <img src={photo} alt="" width="320" height="208" loading="lazy" decoding="async" />
                ) : (
                  <span className="shop-card-noimage">
                    <IconImage size={32} />
                  </span>
                )}
              </span>
              <span className="shop-category-name">
                {category.name}
                <span className="shop-category-count">
                  {category.productCount} {category.productCount === 1 ? 'product' : 'products'}
                </span>
              </span>
            </Link>
          </li>
        )
      })}
    </ul>
  )
}

export default function ShopHome() {
  const latest = useLatestProducts()
  const heroProduct = latest.products.find((product) => product.imageUrl)

  return (
    <>
      <PageMeta
        title=""
        description="Medical equipment importer in Dar es Salaam: patient monitors, imaging, laboratory, respiratory care and hospital furniture. Live stock, prices in TZS, order online or request a quotation."
      />
      <section className="shop-container shop-hero-section" aria-labelledby="hero-title">
        <div className="shop-hero">
          <div className="shop-hero-copy">
            <span className="shop-eyebrow">MEDICAL EQUIPMENT IMPORTER · TANZANIA</span>
            <h1 id="hero-title">Hospital-grade equipment, in stock in Dar es Salaam.</h1>
            <p>
              Patient monitors, diagnostics, respiratory care, hospital furniture and laboratory equipment. See live
              stock, order online, or request a quotation for your facility.
            </p>
            <div className="shop-hero-actions">
              <Link to="/products" className="shop-button shop-button-primary">
                Browse products
                <IconArrow />
              </Link>
              <Link to="/#contact" className="shop-button shop-button-quote">
                <IconDocument />
                Request a quotation
              </Link>
            </div>
          </div>

          <div className={`shop-hero-visual${heroProduct ? '' : ' is-empty'}`}>
            {heroProduct?.imageUrl ? (
              <Link to={`/products/${heroProduct.slug}`} className="shop-hero-product" aria-label={heroProduct.name}>
                <img
                  src={imageSrc(heroProduct.imageUrl)}
                  alt=""
                  width="960"
                  height="640"
                  loading="eager"
                  fetchPriority="high"
                  decoding="async"
                />
                <span className="shop-hero-product-name">{heroProduct.name}</span>
              </Link>
            ) : (
              <span className="shop-hero-placeholder" aria-hidden="true">
                <IconImage size={48} />
              </span>
            )}
          </div>
        </div>
      </section>

      <section id="services" className="shop-container shop-services" aria-label="Our services">
        {SERVICES.map((service) => (
          <div key={service.title} className="shop-service">
            <span className="shop-service-icon">{service.icon}</span>
            <span className="shop-service-text">
              <b>{service.title}</b>
              <span>{service.text}</span>
            </span>
          </div>
        ))}
      </section>

      <section id="categories" className="shop-container shop-section" aria-labelledby="categories-title">
        <h2 id="categories-title">Shop by category</h2>
        <HomeCategories />
      </section>

      <section id="latest" className="shop-container shop-section" aria-labelledby="latest-title">
        <div className="shop-section-head">
          <h2 id="latest-title">New in stock</h2>
          {latest.products.length > 0 && (
            <Link to="/products" className="shop-section-link">
              View all products
              <IconArrow />
            </Link>
          )}
        </div>
        <LatestProducts latest={latest} />
      </section>
    </>
  )
}
