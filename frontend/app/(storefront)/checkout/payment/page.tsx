"use client";

import { useEffect, useState, Suspense } from "react";
import { useSearchParams } from "next/navigation";
import { useSafeRouter } from "@/lib/use-safe-router";
import Script from "next/script";
import { AccountScope } from "@/components/auth/AccountScope";
import { useAuthStore } from "@/stores/auth";
import { useCartStore } from "@/stores/cart";
import { getMyOrder, retryPayment, verifyPayment, type OrderSummary } from "@/lib/orders-api";
import { getApiErrorMessage } from "@/lib/error-messages";
import { trackEvent } from "@/lib/analytics";
import { formatPrice } from "@/lib/format-price";
import { APP_NAME } from "@/lib/constants";
import { Button } from "@/components/ui/button";
import { createIdempotencyKey } from "@/lib/idempotency";
import { buildCheckoutOutcomeUrl } from "@/lib/checkout-outcome";
import { shouldRedirectPaymentToLogin } from "@/lib/checkout-submit";
import { createMutationGate } from "@/lib/mutation-gate";
import {
  clearPendingPayment,
  confirmPendingPayment,
  isAwaitingPayment,
  loadPendingPayment,
  resolvePaymentPageView,
  savePendingPayment,
  type PendingPayment,
} from "@/lib/pending-payment";
import { createRetryableAction } from "@/lib/retryable-action";

function PaymentContent() {
  const searchParams = useSearchParams();
  const { replace, push, isReady } = useSafeRouter();
  const orderId = searchParams ? searchParams.get("orderId") : null;
  const accessToken = useAuthStore((s) => s.accessToken);
  const user = useAuthStore((s) => s.user);
  const sessionStatus = useAuthStore((s) => s.storefrontSessionStatus);
  const clearCart = useCartStore((s) => s.clearCart);
  const clearPendingMerge = useCartStore((s) => s.clearPendingMerge);
  const [order, setOrder] = useState<OrderSummary | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  /** A payment was made that the order does not show yet: "Pay Now" stays hidden. */
  const [pendingPayment, setPendingPayment] = useState<PendingPayment | null>(null);
  const [retryAction] = useState(createRetryableAction);
  const [payGate] = useState(() => createMutationGate());

  // Only signed-out customers go to sign-in — and only after the cookie
  // restore has finished, so a returning customer is not bounced (or looped).
  useEffect(() => {
    if (!shouldRedirectPaymentToLogin({ isReady, orderId, accessToken, sessionStatus })) return;
    replace(
      `/login?redirect=${encodeURIComponent(`/checkout/payment?orderId=${orderId}`)}`,
    );
  }, [accessToken, isReady, orderId, replace, sessionStatus]);

  useEffect(() => {
    let cancelled = false;
    async function load() {
      if (!accessToken || !orderId) return;
      try {
        const data = await getMyOrder(orderId, accessToken);
        if (!cancelled) {
          if (isAwaitingPayment(data.status)) {
            // Nothing stored is not proof that nothing was paid: storage may be blocked.
            setPendingPayment(
              (current) => loadPendingPayment(data.id) ?? (current?.orderId === data.id ? current : null),
            );
          } else {
            clearPendingPayment(data.id);
          }
          setOrder(data);
        }
      } catch (err) {
        if (!cancelled) {
          setError(getApiErrorMessage(err));
        }
      }
    }
    void load();
    return () => {
      cancelled = true;
    };
  }, [accessToken, orderId]);

  /** Safe to call any number of times: it always sends the same verify request and key. */
  const confirmPayment = async (payment: PendingPayment) => {
    setBusy(true);
    const currentToken = () => useAuthStore.getState().accessToken ?? accessToken ?? "";
    const result = await confirmPendingPayment(payment, {
      verify: ({ orderId: paidOrderId, razorpayPaymentId, razorpaySignature, verifyKey }) =>
        verifyPayment({ orderId: paidOrderId, razorpayPaymentId, razorpaySignature }, currentToken(), verifyKey),
      loadOrder: (paidOrderId) => getMyOrder(paidOrderId, currentToken()),
    });
    setBusy(false);
    if (result.kind === "unconfirmed") return;
    // The stored record stays until the order itself shows the payment, so coming back
    // here while it is still processing does not offer to pay again.
    clearPendingMerge();
    clearCart();
    if (result.kind === "settled") {
      clearPendingPayment(payment.orderId);
      push(buildCheckoutOutcomeUrl(result.order));
      return;
    }
    push(`/checkout/success?orderId=${payment.orderId}`);
  };

  const startPayment = async () => {
    if (!accessToken || !order) return;
    setBusy(true);
    setError(null);
    setStatusMessage(null);

    try {
      const payment = await retryAction.run(order.id, (key) => retryPayment(order.id, accessToken, key));
      // The key the server made this payment with; the one built in here may have been replaced since.
      const razorpayKey = payment.razorpayKeyId || process.env.NEXT_PUBLIC_RAZORPAY_KEY_ID;

      if (!razorpayKey) {
        setStatusMessage("Payment gateway is not configured. Contact support.");
        setBusy(false);
        return;
      }

      if (!window.Razorpay) {
        setError("Razorpay SDK is currently unavailable. Please refresh and try again.");
        setBusy(false);
        return;
      }

      const verifyKey = createIdempotencyKey();
      const razorpay = new window.Razorpay({
        key: razorpayKey,
        amount: payment.amount,
        currency: payment.currency,
        order_id: payment.providerOrderId,
        name: APP_NAME,
        description: `Order ${order.orderNumber}`,
        prefill: {
          name: order.shippingAddress?.fullName ?? "",
          contact: order.shippingAddress?.phone ?? "",
          ...(user?.email ? { email: user.email } : {}),
        },
        handler: async (response: {
          razorpay_payment_id: string;
          razorpay_signature: string;
        }) => {
          // From here on the money may be captured. Record that before anything can fail.
          const paid: PendingPayment = {
            orderId: order.id,
            razorpayPaymentId: response.razorpay_payment_id,
            razorpaySignature: response.razorpay_signature,
            verifyKey,
          };
          savePendingPayment(paid);
          setPendingPayment(paid);
          await confirmPayment(paid);
        },
        modal: {
          ondismiss: () => {
            setBusy(false);
          }
        }
      });

      trackEvent("PAYMENT_INITIATED", { orderId: order.id }, user?.id);
      razorpay.open();
    } catch (err) {
      setError(getApiErrorMessage(err));
      setBusy(false);
      // Refused because the order was paid or cancelled elsewhere: show its real state.
      try {
        setOrder(await getMyOrder(order.id, useAuthStore.getState().accessToken ?? accessToken));
      } catch {
        // Keep the order already on screen; the error above still explains the failure.
      }
    }
  };

  // The gate also stops a double click from opening two Razorpay windows.
  const handlePay = () => void payGate.run("pay", startPayment);

  if (!orderId) {
    return <p className="text-sm text-destructive">Missing order ID parameters.</p>;
  }

  if (error && !order) {
    return <p className="text-sm text-destructive">{error}</p>;
  }

  if (!accessToken) {
    return (
      <p className="text-sm text-muted-foreground" role="status">
        {sessionStatus === "checking" ? "Checking your session…" : "Redirecting to sign in…"}
      </p>
    );
  }

  if (!order) {
    return <p className="text-sm text-muted-foreground">Loading order details...</p>;
  }

  const view = resolvePaymentPageView(order, pendingPayment);

  if (view === "cod") {
    return (
      <p className="text-sm text-muted-foreground">
        This order uses Cash on Delivery.{" "}
        <a href={`/orders/${order.id}`} className="underline text-primary">
          View order details
        </a>
      </p>
    );
  }

  if (view === "confirming" && pendingPayment) {
    return (
      <div className="mx-auto max-w-md rounded-2xl border border-border bg-card p-6 shadow-sm">
        <h1 className="mb-4 font-heading text-2xl font-bold text-primary">Confirming your payment</h1>
        <div className="mb-6 grid gap-3 text-sm text-muted-foreground" role="status">
          <p>
            Razorpay has accepted your payment for order{" "}
            <span className="font-mono font-bold text-primary">{order.orderNumber}</span>, and we are
            still confirming it.
          </p>
          <p className="font-medium text-foreground">Please don&apos;t pay again.</p>
          <p>
            If this doesn&apos;t clear in a few minutes, contact us with payment ID{" "}
            <span className="break-all font-mono text-foreground">{pendingPayment.razorpayPaymentId}</span>.
          </p>
        </div>
        <Button
          onClick={() => void confirmPayment(pendingPayment)}
          disabled={busy}
          className="h-12 w-full rounded-full bg-primary font-bold text-white transition-colors hover:bg-accent"
        >
          {busy ? "Checking..." : "Check again"}
        </Button>
        <a href={`/orders/${order.id}`} className="mt-4 inline-block text-sm underline text-primary">
          View order details
        </a>
      </div>
    );
  }

  if (view === "closed") {
    return (
      <div className="mx-auto max-w-md rounded-2xl border border-border bg-card p-6 shadow-sm">
        <h1 className="mb-4 font-heading text-2xl font-bold text-primary">Payment unavailable</h1>
        <p className="text-sm text-muted-foreground">
          This order is in <span className="font-semibold text-primary">{order.status}</span> status and cannot accept payment here.
        </p>
        <a href={`/orders/${order.id}`} className="mt-4 inline-block text-sm underline text-primary">
          View order details
        </a>
      </div>
    );
  }

  return (
    <div className="mx-auto max-w-md rounded-2xl border border-border bg-card p-6 shadow-sm">
      <h1 className="mb-4 font-heading text-2xl font-bold text-primary">Complete Payment</h1>
      <p className="mb-6 text-sm text-muted-foreground">
        Please complete your payment of <span className="font-bold text-primary">{formatPrice(order.total)}</span> for Order <span className="font-mono font-bold text-primary">{order.orderNumber}</span>.
      </p>

      {error && <p className="mb-4 rounded-md bg-destructive/10 px-3 py-2 text-sm text-destructive">{error}</p>}
      {statusMessage && <p className="mb-4 rounded-md bg-secondary px-3 py-2 text-sm text-primary">{statusMessage}</p>}

      <Button
        onClick={handlePay}
        disabled={busy}
        className="w-full h-12 rounded-full bg-primary font-bold text-white transition-colors hover:bg-accent"
      >
        {busy ? "Opening Gateway..." : "Pay Now"}
      </Button>
    </div>
  );
}

export default function CheckoutPaymentPage() {
  return (
    <div className="flex bg-secondary min-h-screen items-center justify-center py-16 px-4">
      <Script
        src="https://checkout.razorpay.com/v1/checkout.js"
        strategy="lazyOnload"
      />
      <Suspense fallback={<p className="text-sm text-muted-foreground">Loading...</p>}>
        <AccountScope>
          <PaymentContent />
        </AccountScope>
      </Suspense>
    </div>
  );
}
