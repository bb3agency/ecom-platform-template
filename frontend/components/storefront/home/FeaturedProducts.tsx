import { fetchFeaturedStorefrontProducts } from "@/lib/storefront-products";
import { ProductCarousel } from "@/components/product/ProductCarousel";
import { SectionHeading } from "./SectionHeading";
import { Leaf } from "lucide-react";

export async function FeaturedProducts() {
  const items = await fetchFeaturedStorefrontProducts(8);

  if (items.length === 0) {
    return (
      <section className="bg-white">
        <div className="mx-auto w-full max-w-[1440px] px-4 py-16 sm:px-6 sm:py-20 lg:px-8">
          <SectionHeading
            eyebrow="This week's pick"
            title="Featured from our farms."
            description="Fresh products from our active catalogue will appear here as our farmers harvest."
            cta={{ label: "Browse catalogue", href: "/products" }}
            className="mb-10"
          />
          <div className="flex flex-col items-center gap-4 rounded-3xl border border-dashed border-[#c5dac2] bg-[#faf8f5] py-20 text-center">
            <div className="flex size-16 items-center justify-center rounded-2xl bg-[#dbe8d8] text-[#23403d]">
              <Leaf className="size-7" aria-hidden />
            </div>
            <div className="max-w-sm">
              <p className="font-heading text-lg font-bold text-[#23403d]">
                Fresh harvest arriving soon
              </p>
              <p className="mt-2 text-sm text-[#767676]">
                Please check back soon.
              </p>
            </div>
          </div>
        </div>
      </section>
    );
  }

  return (
    <section className="bg-white">
      <div className="mx-auto w-full max-w-[1440px] px-4 py-16 sm:px-6 sm:py-20 lg:px-8 lg:py-24">
        <SectionHeading
          eyebrow="This week's pick"
          title="Featured from our farms."
          description="Hand-selected by our team — peak-season produce, traditional spices, and pantry staples worth stocking up on."
          cta={{ label: "Shop all products", href: "/products" }}
          className="mb-10 lg:mb-12"
        />
        <ProductCarousel products={items} />
      </div>
    </section>
  );
}
