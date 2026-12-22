import type { LucideIcon } from "lucide-react";
import { Bell, Bike, ClipboardList, ReceiptText, Store, Truck, Wallet } from "lucide-react";

export interface AdminSettingsLink {
  href: string;
  label: string;
  description: string;
  icon: LucideIcon;
}

const SHIPPING_LINK: AdminSettingsLink = {
  href: "/admin/settings/shipping",
  label: "Shipping",
  description: "Pickup pincode and minimum order",
  icon: Truck,
};

/**
 * The same page while delivery is off. It cannot disappear with the rest of delivery: the store
 * pincode still decides CGST/SGST or IGST on every invoice, and the minimum order value and the
 * owner's own delivery charge are only editable here. The page drops its courier sections (ShippingSettingsPanel).
 */
const TAX_AND_MINIMUM_LINK: AdminSettingsLink = {
  href: SHIPPING_LINK.href,
  label: "Delivery charge & order rules",
  description: "Your delivery charge, order minimum, store pincode",
  icon: ReceiptText,
};

/** Settings sections, for the live delivery switch. Local Delivery only exists while it is on. */
export function getAdminSettingsLinks(deliveryEnabled: boolean): AdminSettingsLink[] {
  return [
    {
      href: "/admin/settings/store",
      label: "Store Profile",
      description: "Name, contact, compliance IDs",
      icon: Store,
    },
    ...(deliveryEnabled
      ? [
          SHIPPING_LINK,
          {
            href: "/admin/settings/local-delivery",
            label: "Local Delivery",
            description: "Whitelisted pincodes you deliver yourself",
            icon: Bike,
          },
        ]
      : [TAX_AND_MINIMUM_LINK]),
    {
      href: "/admin/settings/inventory",
      label: "Inventory",
      description: "Default low-stock threshold",
      icon: ClipboardList,
    },
    {
      href: "/admin/settings/cod",
      label: deliveryEnabled ? "Cash on Delivery" : "Sign-up & reviews",
      description: deliveryEnabled ? "COD enablement and cancellation" : "Sign-up options, reviews, cancellation",
      icon: Wallet,
    },
    {
      href: "/admin/settings/notifications",
      label: "Notifications",
      description: "Channels and per-template routing",
      icon: Bell,
    },
  ];
}
