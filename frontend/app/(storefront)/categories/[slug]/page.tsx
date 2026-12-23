import { cache } from "react";
import Link from "next/link";
import { notFound } from "next/navigation";
import { ChevronRight, Leaf } from "lucide-react";
import { listPath, mainAddress } from "@/components/storefront/page-metadata";
import { ProductGrid } from "@/components/product/ProductGrid";
import { StorefrontPagination } from "@/components/product/StorefrontPagination";
import { getStoreCategories } from "@/lib/categories";
import {
  decodeSlug,
  fetchStorefrontCategoryProducts,
  type StorefrontProductSort,
} from "@/lib/storefront-products";

const VALID_SORTS = new Set<StorefrontProductSort>(["newest", "popularity", "price_asc", "price_desc"]);

interface CategoryProductsPageProps {
  params: Promise<{ slug: string }>;
  searchParams: Promise<{ page?: string; limit?: string; sort?: string }>;
}

function formatCategoryName(slug: string): string {
  if (slug === "spices-condiments") {
    return "Spices & Condiments";
  }
  return slug
    .split("-")
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(" ");
}

/** The category; made from the address, and not `known`, when it cannot be loaded. */
const getCategory = cache(async (slugParam: string) => {
  const slug = decodeSlug(slugParam);
  const category = (await getStoreCategories()).find((c) => c.slug === slug);
  return { slug, name: category?.name || formatCategoryName(slug), known: category !== undefined };
});

export async function generateMetadata({ params, searchParams }: CategoryProductsPageProps) {
  const { slug } = await params;
  const { page } = await searchParams;
  const category = await getCategory(slug);
  return {
    title: `${category.name} — Naturally Grown Products`,
    alternates: category.known ? mainAddress(listPath(`/categories/${category.slug}`, page)) : undefined,
  };
}

export default async function CategoryProductsPage({
  params,
  searchParams,
}: CategoryProductsPageProps) {
  const { slug } = await params;
  const query = await searchParams;
  const page = Math.max(1, Number(query.page ?? "1") || 1);
  const limit = Math.min(48, Math.max(1, Number(query.limit ?? "12") || 12));
  const sort: StorefrontProductSort = VALID_SORTS.has(query.sort as StorefrontProductSort)
    ? (query.sort as StorefrontProductSort)
    : "newest";
  const [{ name: categoryName }, { products, meta, failure }] = await Promise.all([
    getCategory(slug),
    fetchStorefrontCategoryProducts(slug, { page, limit, sort }),
  ]);

  if (failure === "not-found") notFound();

  const total = meta?.total ?? products.length;
  const totalPages = meta?.totalPages ?? 1;
  const pastLastPage = page > 1 && total > 0;

  return (
    <div className="flex min-h-screen flex-col bg-[#eff5ee] pb-16">
      <section className="relative overflow-hidden bg-[#dbe8d8] py-10 md:py-16">
        <div className="mx-auto w-full max-w-[1440px] px-4 lg:px-8">
          <nav
            className="mb-4 flex items-center gap-1.5 text-xs font-bold text-[#767676] sm:text-sm"
            aria-label="Breadcrumb"
          >
            <Link href="/" className="hover:text-[#ec6e55]">
              Home
            </Link>
            <ChevronRight className="size-3" />
            <Link href="/products" className="hover:text-[#ec6e55]">
              Shop
            </Link>
            <ChevronRight className="size-3" />
            <span className="text-[#ec6e55]">{categoryName}</span>
          </nav>
          <p className="text-xs font-bold uppercase tracking-widest text-[#ec6e55]">
            Naturally Grown Category
          </p>
          <h1 className="mt-1 font-heading text-3xl font-bold text-[#23403d] sm:text-4xl">
            {categoryName}
          </h1>
          <p className="mt-2 text-sm font-medium text-[#23403d]/75">
            {total > 0
              ? `${total} active product${total !== 1 ? "s" : ""}`
              : failure
                ? "Products are unavailable right now"
                : "No products in this category yet"}
          </p>
        </div>
      </section>

      <section className="mx-auto w-full max-w-[1440px] px-4 pt-8 lg:px-8">
        {products.length > 0 ? (
          <>
            <ProductGrid products={products} />
            <StorefrontPagination
              page={page}
              totalPages={totalPages}
              basePath={`/categories/${slug}`}
              searchParams={{ sort, limit: String(limit) }}
            />
          </>
        ) : (
          <div className="flex flex-col items-center gap-4 rounded-2xl border border-dashed border-[#c5dac2] bg-white py-24 text-center">
            <Leaf className="size-14 text-[#23403d]/25" aria-hidden />
            <p className="font-heading text-xl font-semibold text-[#23403d]">
              {failure
                ? "We could not load our products"
                : pastLastPage
                  ? "There are no products on this page"
                  : "No products in this category yet"}
            </p>
            <p className="max-w-md text-sm text-[#767676]">
              {failure
                ? "This is a problem on our side. Please try again in a few minutes."
                : pastLastPage
                  ? "This category has fewer pages."
                  : "Please check back soon."}
            </p>
            <Link
              href={pastLastPage ? `/categories/${slug}` : "/products"}
              className="mt-2 inline-flex h-10 items-center justify-center rounded-full bg-[#23403d] px-6 text-sm font-bold text-white transition-colors hover:bg-[#ec6e55]"
            >
              {pastLastPage ? "Go to the first page" : "Browse all products"}
            </Link>
          </div>
        )}
      </section>
    </div>
  );
}
