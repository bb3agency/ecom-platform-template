import { AdminDeliveryOffNotice } from "@/components/admin/AdminDeliveryOffNotice";
import { LocalDeliverySettingsPanel } from "@/components/admin/LocalDeliverySettingsPanel";

export default function AdminLocalDeliverySettingsPage() {
  return (
    <div className="flex flex-col gap-4">
      <AdminDeliveryOffNotice title="Delivery is switched off for this store">
        These pincodes are kept but not used. They apply again if delivery is switched back on.
      </AdminDeliveryOffNotice>
      <LocalDeliverySettingsPanel />
    </div>
  );
}
