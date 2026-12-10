import { useState, useEffect, useRef, useId, lazy, Suspense } from "react";
import useWindowDimensions from "./utils/useWindowDimensions";
import { loadStripe, type Stripe, type StripeCheckoutContact } from "@stripe/stripe-js";
import {
  CheckoutElementsProvider,
  useCheckoutElements,
  ContactDetailsElement,
  ShippingAddressElement,
  PaymentElement,
  type StripeCheckoutElementsValue,
} from "@stripe/react-stripe-js/checkout";
import Modal from "./utils/Modal";
import DefaultButton from "./utils/DefaultButton";
import Stepper from "./utils/Stepper";
import MagnifierButton from "./utils/MagnifierButton";
import LoadError from "./utils/LoadError";
import PageIntro from "./utils/PageIntro";
import { trackEvent } from "./utils/trackEvent";
import { PRICES, formatUsd } from "./utils/prices";
import styles from "../css/pages/buyPage.module.css";
import modalStyles from "../css/utils/modal.module.css";
// (the same list checkout offers and the webhook ships to)
import { isEuropeCountry } from "../../netlify/lib/regions.js";
import { storedTrackingTags, trackingTagsIn } from "../utils/tracking";

// (the carousel library comes down only when the box preview opens)
const ImageCarouselModal = lazy(() => import("./utils/ImageCarouselModal"));

const LCM_MAX_QTY = 12;
const PIN_MAX_QTY = 99;

interface CartState {
  lcmQty: number;
  urgPinQty: number;
  bizzPinQty: number;
}

type ItemSlug = "lcm" | "urg_pin" | "bizz_pin";

// Shipping rate IDs attached to the current session, handed back by
// create-checkout-session. `europe` is null where Europe isn't enabled.
interface ShippingRates {
  us: string;
  europe: string | null;
}

// Where create-checkout-session geolocated the visitor, and whether checkout
// ships there. Both null when the location is unknown.
interface VisitorShipping {
  country: string | null;
  canShip: boolean | null;
}

const countryNames = (() => {
  try {
    return new Intl.DisplayNames(["en"], { type: "region" });
  } catch {
    return null;
  }
})();

function countryName(code: string | null): string | null {
  if (!code) return null;
  try {
    return countryNames?.of(code) ?? null;
  } catch {
    return null;
  }
}

const CART_ITEMS_META: Record<ItemSlug, { name: string; desc: string; img: string; price: number; min: number; max: number }> = {
  lcm: { name: "Love, Career & Magic", desc: "", img: "/images/box_transparent_300.webp", price: PRICES.game, min: 1, max: LCM_MAX_QTY },
  urg_pin: { name: "Urg pin", desc: "An enamel pin of Urg, the Hacker.", img: "/images/members/urg-pin.webp", price: PRICES.pin, min: 0, max: PIN_MAX_QTY },
  bizz_pin: { name: "Bizz pin", desc: "An enamel pin of Bizz Hagglefeet.", img: "/images/members/bizz-pin.webp", price: PRICES.pin, min: 0, max: PIN_MAX_QTY },
};

const BOX_IMAGES = [
  { src: "/images/box_transparent.webp", alt: "Love, Career & Magic box" },
  { src: "/images/cards-fan.webp", alt: "Character cards fan" },
  { src: "/images/cards-floating.webp", alt: "Character cards" },
  { src: "/images/cards-mockup.webp", alt: "Character cards mockup" },
  { src: "/images/rulebook-mockup.webp", alt: "Rulebook mockup" },
];

const UPSELL_PINS = [
  { slug: "urg_pin" as const, name: "Urg pin", desc: "Enamel pin of Urg, the Hacker.", img: "/images/members/urg-pin.webp" },
  { slug: "bizz_pin" as const, name: "Bizz pin", desc: "Enamel pin of Bizz Hagglefeet.", img: "/images/members/bizz-pin.webp" },
];

const InfoIcon = () => (
  <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path stroke="none" d="M0 0h24v24H0z" fill="none" />
    <path d="M12 12m-9 0a9 9 0 1 0 18 0a9 9 0 1 0 -18 0" />
    <path d="M12 8l.01 0" />
    <path d="M11 12l1 0l0 4l1 0" />
  </svg>
);


// where this visit came from (a campaign's tags), sent with the order: the address's own, or the ones
// an earlier page of the visit kept (src/utils/tracking.ts)
function getStoredUtms(): Record<string, string> {
  const tags = { ...storedTrackingTags(), ...trackingTagsIn(new URLSearchParams(window.location.search)) };
  const out: Record<string, string> = {};
  if (tags.utm_source) out.utmSource = tags.utm_source;
  if (tags.utm_medium) out.utmMedium = tags.utm_medium;
  if (tags.utm_campaign) out.utmCampaign = tags.utm_campaign;
  if (tags.utm_content) out.utmContent = tags.utm_content;
  return out;
}

// Stripe.js starts loading with this page's code. If it fails (an ad blocker, a network that blocks
// js.stripe.com), "Try again" asks for it afresh.
const startStripe = (): Promise<Stripe | null> => {
  const key = import.meta.env.DEV ? import.meta.env.VITE_STRIPE_PUBLIC_KEY_TEST : import.meta.env.VITE_STRIPE_PUBLIC_KEY_LIVE;
  try {
    return loadStripe(key);
  } catch (err) {
    return Promise.reject(err);
  }
};
let stripePromise = startStripe();
stripePromise.catch(() => {}); // (the page shows the failure; this keeps it out of the console's uncaught errors)

// How long the payment form gets to appear before the page says it couldn't load it.
const LOAD_TIMEOUT_MS = 20000;

const appearanceBase = {
  inputs: "condensed" as const,
  labels: "auto" as const,
  variables: {
    colorPrimary: "#5f5aa2",
    colorText: "#323232",
    borderRadius: "8px",
  },
};

const appearanceMobile = {
  ...appearanceBase,
  variables: {
    ...appearanceBase.variables,
    spacingUnit: "4px",
    fontSizeBase: "14px",
  },
};


const TOTAL_ELEMENTS = 3;

// Shown when a Stripe call throws instead of returning an error result —
// those messages are written for developers, not buyers.
const GENERIC_CHECKOUT_ERROR = "Something went wrong. Please try again.";

// Same rule as save-checkout-phone: digits and the usual separators, 6–15 digits.
const isValidPhone = (s: string) => {
  const digits = s.replace(/\D/g, "").length;
  return /^\+?[\d\s().-]+$/.test(s.trim()) && digits >= 6 && digits <= 15;
};

// An error that slides open under a form (and closes again, with its words still there as it goes).
// Screen readers hear it through a hidden live region of its own: the sliding copy is just to see.
const ErrorSlide = ({ message, compact, className = styles.checkoutError }: { message: string | null; compact?: boolean; className?: string }) => {
  const last = useRef("");
  if (message) last.current = message;
  return (
    <>
      <div className={`${styles.errorSlide} ${compact ? styles.errorSlideCompact : ""} ${message ? styles.errorSlideVisible : ""}`} aria-hidden="true">
        <div className={styles.errorSlideInner}>
          <p className={className}>{last.current}</p>
        </div>
      </div>
      <p className="visually-hidden" role="alert">{message ?? ""}</p>
    </>
  );
};

const CheckoutFormSkeleton = () => (
  <div className={styles.skeletonForm}>
    <div className={styles.skeletonFormSection}>
      <p className={styles.formSectionLabel}>Contact</p>
      <div className={`${styles.skeletonBlock} ${styles.skeletonField}`} />
    </div>
    <div className={styles.skeletonFormSection}>
      <p className={styles.formSectionLabel}>Shipping</p>
      <div className={`${styles.skeletonBlock} ${styles.skeletonField}`} />
    </div>
    <div className={styles.skeletonFormSection}>
      <p className={styles.formSectionLabel}>Payment</p>
      <div className={`${styles.skeletonBlock} ${styles.skeletonCard}`} />
    </div>
    <div className={`${styles.skeletonBlock} ${styles.skeletonButton}`} />
  </div>
);

// ── Checkout form ─────────────────────────────────────────────────────────────

interface CheckoutFormProps {
  sessionId: string | null;
  shippingRates: ShippingRates | null;
  // (kept by the page, so a cart change that has to start a new session doesn't lose them)
  phone: string;
  onPhone: (phone: string) => void;
  termsAgreed: boolean;
  onTermsAgreed: (agreed: boolean) => void;
  onEmailCaptured: (email: string) => void;
  onOpenInternational: () => void;
  onOpenMissingCountry: () => void;
  onCountry: (country: string) => void;
  onLoadFailed: (why: string) => void;
}

const CheckoutForm = ({ sessionId, shippingRates, phone, onPhone, termsAgreed, onTermsAgreed, onEmailCaptured, onOpenInternational, onOpenMissingCountry, onCountry, onLoadFailed }: CheckoutFormProps) => {
  const checkoutState = useCheckoutElements();
  const [readyCount, setReadyCount] = useState(0);
  const [loading, setLoading] = useState(false);
  const [shippingSyncing, setShippingSyncing] = useState(false);
  const requestedRateRef = useRef<string | null>(null);
  const pendingRateUpdates = useRef(0);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  // Europe deliveries need a phone number for the carrier; US ones don't.
  const [shippingCountry, setShippingCountry] = useState<string | undefined>(undefined);
  // (the page's opening line follows the country they ship to)
  const onCountryRef = useRef(onCountry);
  onCountryRef.current = onCountry;
  useEffect(() => {
    if (shippingCountry) onCountryRef.current(shippingCountry);
  }, [shippingCountry]);
  const [phoneTouched, setPhoneTouched] = useState(false);
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastCapturedEmailRef = useRef("");
  const termsRef = useRef<HTMLInputElement>(null);
  const phoneErrorId = useId();

  useEffect(() => () => { if (debounceRef.current) clearTimeout(debounceRef.current); }, []);

  const onReady = () => setReadyCount((n) => n + 1);
  const allReady = readyCount >= TOTAL_ELEMENTS;

  // The form never arriving (Stripe.js blocked or stuck, an element that failed, a session Stripe
  // won't open) is said out loud, rather than leaving the skeleton shimmering.
  const onLoadFailedRef = useRef(onLoadFailed);
  onLoadFailedRef.current = onLoadFailed;
  useEffect(() => {
    if (allReady) return;
    const t = setTimeout(() => onLoadFailedRef.current("timeout"), LOAD_TIMEOUT_MS);
    return () => clearTimeout(t);
  }, [allReady]);
  const stateError = checkoutState.type === "error" ? checkoutState.error.message : null;
  useEffect(() => {
    if (stateError) onLoadFailedRef.current(`session: ${stateError}`);
  }, [stateError]);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const onLoadError = (e: any) => onLoadFailed(`element: ${e?.error?.message ?? "unknown"}`);

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const handleContactChange = (e: any) => {
    const email = e.value?.email ?? "";
    if (debounceRef.current) clearTimeout(debounceRef.current);
    debounceRef.current = setTimeout(() => {
      if (!email || email === lastCapturedEmailRef.current) return;
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return;
      lastCapturedEmailRef.current = email;
      // Hand the address up before the session check: if a cart change has
      // to start a new session, the parent prefills it there.
      onEmailCaptured(email);
      if (!sessionId) return;
      fetch("/.netlify/functions/save-checkout-email", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sessionId, email }),
      }).catch(() => {});
    }, 800);
  };

  useEffect(() => {
    if (allReady) trackEvent("checkout_form_ready");
  }, [allReady]);

  // Second trigger for the rate switch: the country on the session itself.
  // The address element can arrive with a country already filled in (e.g.
  // from the buyer's location) without firing onChange, which would leave a
  // European address on the free US rate.
  const sessionCountry =
    checkoutState.type === "success" ? checkoutState.checkout.shippingAddress?.address.country : undefined;
  const syncShippingRateRef = useRef<(country: string | undefined) => void>(() => {});
  useEffect(() => {
    syncShippingRateRef.current(sessionCountry);
    if (sessionCountry) setShippingCountry(sessionCountry);
  }, [sessionCountry]);

  if (checkoutState.type === "error") return null; // (the page shows the failure)

  const checkout = checkoutState.type !== "loading" ? checkoutState.checkout : null;

  // Both rates ride on the session; the country dropdown picks between them.
  // US gets the free rate, any other country the address element allows
  // (the server limits it to Europe) gets the Europe rate.
  const syncShippingRate = async (country: string | undefined) => {
    if (!checkout || !shippingRates?.europe || !country) return;
    // (a country we don't ship to, Malta say, keeps the rate it has: Europe's is only for Europe's list)
    if (country !== "US" && !isEuropeCountry(country)) return;
    const target = country === "US" ? shippingRates.us : shippingRates.europe;
    // Compare against the last rate we asked for, not the session snapshot —
    // a quick US → DE → US flip would otherwise see the stale US rate and
    // skip the switch back.
    const current = requestedRateRef.current ?? checkout.shipping?.shippingOption.id;
    if (current === target) return;
    requestedRateRef.current = target;
    pendingRateUpdates.current += 1;
    setShippingSyncing(true);
    try {
      const result = await checkout.updateShippingOption(target);
      if (result.type === "error") {
        requestedRateRef.current = null;
        setErrorMessage(result.error.message);
      } else {
        setErrorMessage(null);
        if (target === shippingRates.europe) {
          trackEvent("checkout_europe_shipping_selected", { country });
        }
      }
    } catch (err) {
      // Forget the request so picking the country again retries it.
      requestedRateRef.current = null;
      trackEvent("checkout_error", { error_message: `shipping_rate: ${err instanceof Error ? err.message : String(err)}` });
      setErrorMessage(GENERIC_CHECKOUT_ERROR);
    } finally {
      // Always release the Pay button, or a failed update would lock it.
      pendingRateUpdates.current -= 1;
      if (pendingRateUpdates.current === 0) setShippingSyncing(false);
    }
  };
  syncShippingRateRef.current = syncShippingRate;

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const handleShippingChange = (e: any) => {
    const country = e.value?.address?.country;
    if (country) setShippingCountry(country);
    syncShippingRate(country);
  };

  // The address element only offers the US and (when it's open) Europe.
  const needsPhone = !!shippingRates?.europe && !!shippingCountry && isEuropeCountry(shippingCountry);
  const phoneValid = isValidPhone(phone);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!checkout) return;
    if (needsPhone && !phoneValid) {
      setPhoneTouched(true);
      return;
    }
    // (said, rather than a Pay button that just won't press)
    if (!termsAgreed) {
      setErrorMessage("Please agree to the terms of service and privacy policy.");
      termsRef.current?.focus();
      return;
    }
    setLoading(true);
    setErrorMessage(null);
    trackEvent("checkout_submitted");
    try {
      // The phone goes on the order before payment, so a Europe order is never
      // without one.
      if (needsPhone) {
        const saved = sessionId
          ? await fetch("/.netlify/functions/save-checkout-phone", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ sessionId, phone: phone.trim() }),
            }).then((r) => r.ok, () => false)
          : false;
        if (!saved) {
          trackEvent("checkout_error", { error_message: "phone_save_failed" });
          setErrorMessage("We couldn't save your phone number. Please try again.");
          setLoading(false);
          return;
        }
      }
      const result = await checkout.confirm();
      if (result.type === "error") {
        trackEvent("checkout_error", { error_message: result.error.message });
        setErrorMessage(result.error.message);
        setLoading(false);
      }
      // On success Stripe redirects to /thankyou, so the button stays in
      // its processing state until the page unloads.
    } catch (err) {
      // confirm() can throw (integration errors, network failures) rather
      // than return an error result — without this the button stays on
      // "Processing..." with nothing on screen.
      trackEvent("checkout_error", { error_message: err instanceof Error ? err.message : String(err) });
      setErrorMessage(GENERIC_CHECKOUT_ERROR);
      setLoading(false);
    }
  };

  return (
    <div className={styles.checkoutFormWrapper}>
      {!allReady && <CheckoutFormSkeleton />}
      <form
        onSubmit={handleSubmit}
        className={`${styles.checkoutForm} ${!allReady ? styles.checkoutFormHiding : ""}`.trim()}
        style={{ visibility: allReady ? "visible" : "hidden" }}
      >
        <div className={styles.formSection}>
          <p className={styles.formSectionLabel}>Contact</p>
          <ContactDetailsElement onReady={onReady} onLoadError={onLoadError} onChange={handleContactChange} />
        </div>
        <div className={styles.formSection}>
          <p className={styles.formSectionLabel}>
            Shipping
            {shippingRates?.europe && (
              <button
                className={styles.shippingLabelBtn}
                onClick={onOpenInternational}
                type="button"
              >
                Shipping to Europe?
              </button>
            )}
          </p>
          <ShippingAddressElement onReady={onReady} onLoadError={onLoadError} onChange={handleShippingChange} />
          {needsPhone && <EuropeDelayAlert compact />}
          {needsPhone && (
            <div className={styles.phoneField}>
              <label className={`${styles.phoneBox} ${phone ? styles.phoneBoxFilled : ""} ${phoneTouched && !phoneValid ? styles.phoneBoxInvalid : ""}`.trim()}>
                <input
                  type="tel"
                  autoComplete="tel"
                  inputMode="tel"
                  aria-invalid={phoneTouched && !phoneValid}
                  aria-describedby={phoneTouched && !phoneValid ? phoneErrorId : undefined}
                  value={phone}
                  onChange={(e) => onPhone(e.target.value)}
                  onBlur={() => setPhoneTouched(true)}
                  className={styles.phoneInput}
                />
                <span className={styles.phoneLabel}>Phone number</span>
              </label>
              {phoneTouched && !phoneValid && <p id={phoneErrorId} className={styles.phoneError}>Please enter a valid phone number.</p>}
            </div>
          )}
          <button className={styles.missingCountryLink} onClick={onOpenMissingCountry} type="button">
            Don’t see your country?
          </button>
        </div>
        <div className={styles.formSection}>
          <p className={styles.formSectionLabel}>Payment</p>
          <PaymentElement onReady={onReady} onLoadError={onLoadError} />
        </div>
        <ErrorSlide message={errorMessage} />
        <label className={styles.termsLabel}>
          <input
            ref={termsRef}
            type="checkbox"
            checked={termsAgreed}
            onChange={(e) => {
              onTermsAgreed(e.target.checked);
              if (e.target.checked) setErrorMessage(null);
            }}
            className={styles.termsCheckbox}
          />
          <span>
            I agree to the{" "}
            <a href="/terms" target="_blank" rel="noreferrer" className={styles.termsLink}>
              <span className={styles.termsLong}>terms of service and privacy policy</span>
              <span className={styles.termsShort}>terms &amp; privacy policy</span>
            </a>
          </span>
        </label>
        {/* (the amount on the button too: on a phone the order summary is far above) */}
        <DefaultButton
          button="submit"
          color="purple"
          className={styles.payButton}
          disabled={shippingSyncing || !checkout?.canConfirm || (needsPhone && !phoneValid)}
          loading={loading}
          text={loading ? "Processing..." : checkout ? `Pay ${checkout.total.total.amount}` : "Pay now"}
        />
      </form>
    </div>
  );
};

// ── Cart upsell ───────────────────────────────────────────────────────────────

const CartUpsell = ({
  cart,
  onUpdateItem,
  updatingSlug,
}: {
  cart: CartState;
  onUpdateItem: (slug: ItemSlug, qty: number) => Promise<void>;
  updatingSlug: ItemSlug | null;
}) => {
  const { isDesktop } = useWindowDimensions();
  const [previewPin, setPreviewPin] = useState<{ src: string; alt: string } | null>(null);
  const [currentIndex, setCurrentIndex] = useState(0);

  const upsells = UPSELL_PINS.filter(
    (p) => (p.slug === "urg_pin" ? cart.urgPinQty : cart.bizzPinQty) === 0
  );

  useEffect(() => {
    if (upsells.length > 0 && currentIndex >= upsells.length) {
      setCurrentIndex(upsells.length - 1);
    }
  }, [upsells.length, currentIndex]);

  if (upsells.length === 0) return null;

  const safeIndex = Math.min(currentIndex, upsells.length - 1);

  const upsellItem = (pin: typeof UPSELL_PINS[number]) => (
    <div className={styles.cartUpsellItem}>
      <MagnifierButton size="sm" onClick={() => setPreviewPin({ src: pin.img, alt: pin.name })} ariaLabel={`Preview ${pin.name}`}>
        <img src={pin.img} alt={pin.name} className={styles.cartUpsellImage} />
      </MagnifierButton>
      <div className={styles.cartUpsellInfo}>
        <p className={styles.cartUpsellName}>{pin.name}</p>
        <p className={styles.cartUpsellDesc}>{pin.desc}</p>
      </div>
      <div className={styles.cartUpsellActions}>
        <span className={styles.cartUpsellPrice}>{formatUsd(PRICES.pin)}</span>
        <button
          className={styles.cartUpsellBtn}
          onClick={() => onUpdateItem(pin.slug, 1)}
          disabled={updatingSlug !== null}
        >
          {updatingSlug === pin.slug
            ? <span className={styles.spinner} aria-label="Loading" />
            : "+ Add"}
        </button>
      </div>
    </div>
  );

  return (
    <>
      <div className={styles.upsellCard}>
        {isDesktop ? (
          <>
            <p className={styles.cartUpsellLabel}>Add to your order</p>
            {upsells.map((pin) => (
              <div key={pin.slug}>{upsellItem(pin)}</div>
            ))}
          </>
        ) : (
          <>
            <div className={styles.upsellCarouselHeader}>
              <p className={styles.cartUpsellLabel}>Add to your order</p>
              <div className={styles.upsellNavButtons}>
              <button
                  className={styles.upsellNavBtn}
                  onClick={() => setCurrentIndex((i) => Math.max(0, i - 1))}
                  disabled={safeIndex === 0}
                  aria-label="Previous add-on"
                >←</button>
                <button
                  className={styles.upsellNavBtn}
                  onClick={() => setCurrentIndex((i) => Math.min(upsells.length - 1, i + 1))}
                  disabled={safeIndex === upsells.length - 1}
                  aria-label="Next add-on"
                >→</button>
              </div>
            </div>
            <div className={styles.upsellCarouselViewport}>
              <div
                className={styles.upsellCarouselTrack}
                style={{ transform: `translateX(-${safeIndex * 100}%)` }}
              >
                {upsells.map((pin, i) => (
                  <div
                    key={pin.slug}
                    className={styles.upsellCarouselSlide}
                    // (the slides scrolled out of view can't be tabbed to. React 18 doesn't pass `inert` on.)
                    ref={(el) => { el?.toggleAttribute("inert", i !== safeIndex); }}
                  >
                    {upsellItem(pin)}
                  </div>
                ))}
              </div>
            </div>
          </>
        )}
      </div>

      {previewPin && (
        <Modal onClose={() => setPreviewPin(null)} ariaLabel={previewPin.alt}>
          <img src={previewPin.src} alt={previewPin.alt} className={styles.pinPreviewImage} />
        </Modal>
      )}

    </>
  );
};

// ── Cart summary (must be inside CheckoutElementsProvider for promo code) ─────

const CartSummary = ({
  cart,
  onUpdateItem,
  updatingSlug,
  shippingRates,
  appliedPromo,
  onPromo,
}: {
  cart: CartState;
  onUpdateItem: (slug: ItemSlug, qty: number) => Promise<void>;
  updatingSlug: ItemSlug | null;
  shippingRates: ShippingRates | null;
  // the code the buyer applied, kept by the page so it outlives a session
  appliedPromo: string | null;
  onPromo: (code: string | null) => void;
}) => {
  const checkoutState = useCheckoutElements();
  const checkout = checkoutState.type === "success" ? checkoutState.checkout : null;
  const europeShipping =
    shippingRates?.europe && checkout?.shipping?.shippingOption.id === shippingRates.europe
      ? checkout.shipping.shippingOption
      : null;

  const [editItem, setEditItem] = useState<{ slug: ItemSlug; qty: number } | null>(null);
  const [boxCarouselOpen, setBoxCarouselOpen] = useState(false);
  const [previewPin, setPreviewPin] = useState<{ src: string; alt: string } | null>(null);

  const [detailsOpen, setDetailsOpen] = useState(false);
  const [promoOpen, setPromoOpen] = useState(false);
  const [promoCode, setPromoCode] = useState("");
  const [promoLoading, setPromoLoading] = useState(false);
  const [promoError, setPromoError] = useState<string | null>(null);
  const [taxInfoOpen, setTaxInfoOpen] = useState(false);
  const detailsId = useId();
  const taxInfoId = useId();

  // What the session says, not what was typed: a code Stripe has dropped doesn't show as applied.
  const hasDiscount = !!checkout?.discountAmounts?.length;
  const shownCode = hasDiscount ? appliedPromo ?? checkout?.discountAmounts?.[0]?.promotionCode ?? checkout?.discountAmounts?.[0]?.displayName ?? null : null;

  // A cart change can leave the session without the buyer's code (when it had to start a new one):
  // it's put back, and if it no longer applies they're told so, rather than paying full price unawares.
  const reapplying = useRef(false);
  useEffect(() => {
    if (!checkout || hasDiscount || !appliedPromo || reapplying.current) return;
    reapplying.current = true;
    const lost = (why?: string) => {
      onPromo(null);
      setPromoError(`${appliedPromo} couldn't be kept on your order${why ? `: ${why}` : "."}`);
      trackEvent("checkout_error", { error_message: `promo_reapply: ${why ?? "threw"}` });
    };
    checkout
      .applyPromotionCode(appliedPromo)
      .then((result) => result.type === "error" && lost(result.error.message), () => lost())
      .finally(() => { reapplying.current = false; });
  }, [checkout, hasDiscount, appliedPromo, onPromo]);

  const handleApplyPromo = async () => {
    if (!checkout || !promoCode.trim()) return;
    setPromoLoading(true);
    setPromoError(null);
    try {
      const code = promoCode.trim().toUpperCase();
      const result = await checkout.applyPromotionCode(code);
      if (result.type === "error") {
        setPromoError(result.error.message || "Invalid promo code.");
      } else {
        onPromo(code);
        setPromoCode("");
        setPromoOpen(false);
      }
    } catch {
      setPromoError("Couldn't apply code. Try again.");
    }
    setPromoLoading(false);
  };

  const handleRemovePromo = async () => {
    // (forgotten first, so it isn't put back as it goes)
    onPromo(null);
    try {
      await checkout?.removePromotionCode();
    } catch {
      // ignore
    }
  };

  const activeItems = (["lcm", "urg_pin", "bizz_pin"] as ItemSlug[])
    .map((slug) => {
      const qty = slug === "lcm" ? cart.lcmQty : slug === "urg_pin" ? cart.urgPinQty : cart.bizzPinQty;
      return { slug, qty, ...CART_ITEMS_META[slug] };
    })
    .filter((item) => item.qty > 0);

  // The session's own line amounts once it's loaded (its lines come in the cart's order); the
  // page's prices only until then, or if the two don't line up.
  const sessionLines =
    checkout &&
    checkout.lineItems.length === activeItems.length &&
    checkout.lineItems.every((li, i) => li.quantity === activeItems[i].qty)
      ? checkout.lineItems
      : null;

  const handleEditConfirm = async () => {
    if (!editItem) return;
    const { slug, qty } = editItem;
    setEditItem(null);
    await onUpdateItem(slug, qty);
  };

  const handleRemoveItem = async () => {
    if (!editItem) return;
    const { slug } = editItem;
    setEditItem(null);
    await onUpdateItem(slug, 0);
  };

  return (
    <div className={styles.cartSummary}>
      <div className={styles.cartSummaryHeader}>
        <p className={styles.cartSummaryEyebrow}>Your order</p>
        <button
          className={styles.cartDetailsToggle}
          onClick={() => setDetailsOpen((o) => !o)}
          aria-expanded={detailsOpen}
          aria-controls={detailsId}
        >
          {detailsOpen ? "Hide ▴" : "See details ▾"}
        </button>
      </div>
      <div className={styles.cartItems}>
        {activeItems.map((item, i) => (
          <div key={item.slug} className={styles.cartItem}>
            {item.slug === "lcm" ? (
              <MagnifierButton size="sm" onClick={() => setBoxCarouselOpen(true)} ariaLabel="Preview game box">
                <img src={item.img} alt={item.name} className={styles.cartItemImage} />
              </MagnifierButton>
            ) : (
              <MagnifierButton size="sm" onClick={() => setPreviewPin({ src: item.img, alt: item.name })} ariaLabel={`Preview ${item.name}`}>
                <img src={item.img} alt={item.name} className={styles.cartItemImage} />
              </MagnifierButton>
            )}
            <div className={styles.cartItemInfo}>
              <p className={styles.cartItemName}>{item.name}</p>
              <button
                className={styles.cartQtyBtn}
                onClick={() => setEditItem({ slug: item.slug, qty: item.qty })}
                disabled={updatingSlug !== null}
              >
                Qty {item.qty} ▾
              </button>
            </div>
            <p className={styles.cartItemPrice}>{sessionLines?.[i].subtotal.amount ?? formatUsd(item.price * item.qty)}</p>
          </div>
        ))}
      </div>

      <hr className={styles.cartDivider} />

      {shownCode ? (
        <div className={styles.promoApplied}>
          <span className={styles.promoAppliedCode}>{shownCode} applied</span>
          <button className={styles.promoRemoveBtn} onClick={handleRemovePromo}>Remove</button>
        </div>
      ) : (
        <div className={styles.promoSection}>
          {promoOpen ? (
            <div className={styles.promoInputRow}>
              <input
                className={styles.promoInput}
                type="text"
                placeholder="Promo code"
                aria-label="Promo code"
                value={promoCode}
                onChange={(e) => setPromoCode(e.target.value.toUpperCase())}
                onKeyDown={(e) => e.key === "Enter" && handleApplyPromo()}
                autoFocus
              />
              <DefaultButton
                compact
                onClick={handleApplyPromo}
                disabled={!promoCode.trim()}
                loading={promoLoading}
                text="Apply"
              />
            </div>
          ) : (
            <button className={styles.promoToggleBtn} onClick={() => setPromoOpen(true)}>
              + Add promotion code
            </button>
          )}
          <ErrorSlide message={promoError} compact className={styles.promoError} />
        </div>
      )}

      <div id={detailsId} className={`${styles.cartDetailsCollapse} ${detailsOpen ? styles.cartDetailsOpen : ""}`}>
        <div className={styles.cartDetailsInner}>
          <div className={styles.cartRow}>
            <span className={styles.cartRowLabel}>Subtotal</span>
            {checkout
              ? <span>{checkout.total.subtotal.amount}</span>
              : <span className={styles.cartAmountSkeleton} />}
          </div>
          {checkout && checkout.total.discount.minorUnitsAmount > 0 && (
            <div className={styles.cartRow}>
              <span>Discount</span>
              <span className={styles.cartDiscount}>-{checkout.total.discount.amount}</span>
            </div>
          )}
          <div className={styles.cartRow}>
            <span className={styles.cartRowLabel}>Shipping</span>
            <span>{europeShipping ? `${europeShipping.amount} to Europe` : "Free US shipping"}</span>
          </div>
          <div className={styles.cartRow}>
            <span className={`${styles.cartTaxLabel} ${styles.cartRowLabel}`}>
              Tax
              <button
                type="button"
                className={`${styles.taxInfoIcon} ${taxInfoOpen ? styles.taxInfoOpen : ""}`}
                aria-label="About tax"
                aria-describedby={taxInfoId}
                aria-expanded={taxInfoOpen}
                onClick={() => setTaxInfoOpen((o) => !o)}
                onBlur={() => setTaxInfoOpen(false)}
              >
                <InfoIcon />
                <span id={taxInfoId} role="tooltip" className={styles.taxInfoBubble}>
                  Tax is determined by shipping information.
                </span>
              </button>
            </span>
            {!checkout ? (
              <span className={styles.cartAmountSkeleton} />
            ) : checkout.shippingAddress !== null ? (
              <span>{checkout.total.taxExclusive.amount}</span>
            ) : (
              <span className={styles.cartTaxPending}>Enter address to calculate</span>
            )}
          </div>
        </div>
      </div>
      {/* (the total stays in view on a phone, with only the breakdown folded away) */}
      <hr className={styles.cartTotalDivider} />
      <div className={`${styles.cartRow} ${styles.cartTotalRow}`}>
        <span>Total</span>
        {checkout
          ? <span>{checkout.total.total.amount}</span>
          : <span className={`${styles.cartAmountSkeleton} ${styles.cartTotalSkeleton}`} />}
      </div>

      {previewPin && (
        <Modal onClose={() => setPreviewPin(null)} ariaLabel={previewPin.alt}>
          <img src={previewPin.src} alt={previewPin.alt} className={styles.pinPreviewImage} />
        </Modal>
      )}

      {boxCarouselOpen && (
        <Suspense fallback={null}>
          <ImageCarouselModal images={BOX_IMAGES} ariaLabel="Game contents preview" onClose={() => setBoxCarouselOpen(false)} />
        </Suspense>
      )}

      {editItem && (
        <Modal onClose={() => setEditItem(null)} ariaLabel="Edit quantity">
          <h3 className={styles.modalTitle}>{CART_ITEMS_META[editItem.slug].name}</h3>
          {(() => {
            const desc = editItem.slug === "lcm" && editItem.qty >= LCM_MAX_QTY
              ? <span>Need more than 12? <a href="mailto:1min@unicornwithwings.com" className={styles.modalLink}>Send me an email</a>.</span>
              : CART_ITEMS_META[editItem.slug].desc;
            return (
              <div className={`${styles.qtyDescSlide} ${desc ? styles.qtyDescSlideVisible : ""}`}>
                <div className={styles.errorSlideInner}>
                  <p className={styles.qtyModalDesc}>{desc}</p>
                </div>
              </div>
            );
          })()}
          <Stepper
            value={editItem.qty}
            onChange={(qty) => setEditItem({ ...editItem, qty })}
            min={CART_ITEMS_META[editItem.slug].min}
            max={CART_ITEMS_META[editItem.slug].max}
            size="lg"
          />
          <div className={`${modalStyles.actions} ${styles.qtyModalButtons}`}>
            {CART_ITEMS_META[editItem.slug].min === 0 && (
              <DefaultButton onClick={handleRemoveItem} disabled={updatingSlug !== null} text="Remove" variant="secondary" border="dark" />
            )}
            <DefaultButton onClick={handleEditConfirm} disabled={updatingSlug !== null} text="Update" />
          </div>
        </Modal>
      )}
    </div>
  );
};

// ── Europe delivery alert ─────────────────────────────────────────────────────

// Shown wherever a European buyer is about to pay: the first wave through the
// Hungarian fulfillment partner is slow, and they should know before they buy.
const EuropeDelayAlert = ({ compact = false }: { compact?: boolean }) => (
  <div className={`${styles.europeAlert} ${compact ? styles.europeAlertCompact : ""}`.trim()} role="note">
    <p className={styles.europeAlertTitle}>
      ⚠️ European orders may take up to a few months to arrive
    </p>
    <p className={styles.europeAlertBody}>
      This is my first time shipping with our European fulfillment partner. A slower
      delivery is the cost of keeping shipping cheap, with <strong>no surprise import
      duty fees</strong> when it arrives.
    </p>
  </div>
);

// ── International modal ───────────────────────────────────────────────────────

const InternationalModal = ({ onClose }: { onClose: () => void }) => {
  const titleId = useId();
  return (
    <Modal onClose={onClose} ariaLabelledBy={titleId}>
      <h2 id={titleId} className={styles.modalTitle}>Shipping to Europe 🇪🇺</h2>
      <p className={styles.modalBody}>
        Love, Career &amp; Magic is finally available in Europe! I’m working
        with a Europe-based logistics company so I can get the game to you
        without the shipping costing a fortune.{" "}
        <a
          href="https://pegasusgames.medium.com/love-career-magic-is-now-available-in-europe-6f69a8c529f0"
          target="_blank"
          rel="noreferrer"
          className={styles.modalLink}
        >
          Read more about shipping to Europe here.
        </a>
      </p>
      <p className={styles.modalNotice}>
        <strong>Please note: European orders may take up to a few months to
        arrive.</strong> It’s my first time working with our European
        fulfillment partner, and it’s the cost of keeping shipping cheap with
        no surprise import duty fees. Thank you for understanding!
      </p>
      <div className={modalStyles.actions}>
        <DefaultButton onClick={onClose} text="Got it" />
      </div>
    </Modal>
  );
};

// ── Shipping waitlist ─────────────────────────────────────────────────────────

const ShippingWaitlistForm = ({ country }: { country: string }) => {
  const [email, setEmail] = useState("");
  const [status, setStatus] = useState<"idle" | "sending" | "done">("idle");
  const [error, setError] = useState<string | null>(null);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!email.trim()) return;
    setStatus("sending");
    setError(null);
    try {
      const res = await fetch("/.netlify/functions/shipping-waitlist", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: email.trim() }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || GENERIC_CHECKOUT_ERROR);
      setStatus("done");
      trackEvent("shipping_waitlist_signup", { country });
    } catch (err) {
      setStatus("idle");
      setError(err instanceof Error ? err.message : GENERIC_CHECKOUT_ERROR);
    }
  };

  if (status === "done") {
    return <p className={styles.waitlistDone} role="status">Thanks! You’re on the list.</p>;
  }

  return (
    <form className={styles.waitlistForm} onSubmit={handleSubmit}>
      <div className={styles.promoInputRow}>
        <input
          type="email"
          required
          className={styles.promoInput}
          placeholder="Email address"
          aria-label="Email address"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
        />
        <DefaultButton button="submit" compact disabled={!email.trim()} loading={status === "sending"} text="Notify me" />
      </div>
      {error && <p className={styles.promoError} role="alert">{error}</p>}
    </form>
  );
};

// Shown up front to visitors geolocated outside the shipping area, so they
// don't fill out the whole form before finding their country missing.
const ShippingWaitlistNotice = ({ country }: { country: string }) => {
  const name = countryName(country);
  useEffect(() => {
    trackEvent("shipping_waitlist_shown", { country });
  }, [country]);

  return (
    <div className={styles.waitlistNotice}>
      <p className={styles.waitlistNoticeTitle}>
        {name ? `We don't ship to ${name} yet` : "We don't ship to your country yet"}
      </p>
      <p className={styles.waitlistNoticeBody}>
        Leave your email and I’ll let you know when we do.
      </p>
      <ShippingWaitlistForm country={country} />
    </div>
  );
};

const MissingCountryModal = ({ europeEnabled, onClose }: { europeEnabled: boolean; onClose: () => void }) => {
  const titleId = useId();
  return (
    <Modal onClose={onClose} ariaLabelledBy={titleId}>
      <h2 id={titleId} className={styles.modalTitle}>Don’t see your country?</h2>
      <p className={styles.modalBody}>
        Right now I can only ship to the US{europeEnabled ? " and Europe" : ""}.{" "}
        <a href="/contact" target="_blank" rel="noreferrer" className={styles.modalLink}>
          Contact me
        </a>{" "}
        and I’ll see if I can get your country added.
      </p>
      <div className={modalStyles.actions}>
        <DefaultButton onClick={onClose} text="Got it" />
      </div>
    </Modal>
  );
};

// a country's flag, from its two-letter code
const flagOf = (code: string) =>
  /^[A-Z]{2}$/.test(code) ? String.fromCodePoint(...[...code].map((c) => 0x1f1e6 + c.charCodeAt(0) - 65)) : "";

// The opening's line about shipping: for the country they're shipping to (picked in the form), or
// else where they seem to be (create-checkout-session's lookup), or else what ships where.
const shippingLine = (country: string | null, canShip: boolean | null, europe: boolean) => {
  if (country === "US") return "Free shipping anywhere in the US 📦";
  const name = countryName(country);
  if (country && name && canShip !== false) return `Now shipping to ${name} ${flagOf(country)}`.trim();
  if (country && canShip === false) return europe ? "Shipping to the US and Europe 📦" : "Shipping to the US 📦";
  return europe ? "Free shipping in the US, and now shipping to Europe 📦" : "Free shipping anywhere in the US 📦";
};

const CheckoutIntro = ({ line = shippingLine(null, null, false) }: { line?: string }) => (
  <PageIntro eyebrow="Secure checkout" title="Checkout" lead={<span key={line} className={styles.lede}>{line}</span>} />
);

// ── Page ──────────────────────────────────────────────────────────────────────

const returnUrl = () => `${window.location.origin}/thankyou?checkout_flow=custom_checkout&checkout_session_id={CHECKOUT_SESSION_ID}`;

const itemsOf = (cart: CartState): Record<string, number> => ({
  lcm: cart.lcmQty,
  ...(cart.urgPinQty > 0 && { urg_pin: cart.urgPinQty }),
  ...(cart.bizzPinQty > 0 && { bizz_pin: cart.bizzPinQty }),
});

// A recovery email's link carries the buyer's address as ?prefilled_email=. It's read once and taken
// out of the address bar straight away, so it isn't passed on to analytics with the page's address.
let prefilledEmail: string | null | undefined;
const takePrefilledEmail = () => {
  if (prefilledEmail !== undefined) return prefilledEmail;
  const url = new URL(window.location.href);
  prefilledEmail = url.searchParams.get("prefilled_email");
  if (prefilledEmail) {
    url.searchParams.delete("prefilled_email");
    window.history.replaceState(window.history.state, "", url.pathname + url.search + url.hash);
  }
  return prefilledEmail;
};

// Hands the page the live checkout (it sits inside the provider; the page doesn't), so a cart change
// can update the session in place.
const CheckoutHandle = ({ handle }: { handle: React.MutableRefObject<StripeCheckoutElementsValue | null> }) => {
  const state = useCheckoutElements();
  useEffect(() => {
    handle.current = state.type === "success" ? state.checkout : null;
    return () => { handle.current = null; };
  }, [state, handle]);
  return null;
};

const CheckoutPage = () => {
  const { isDesktop } = useWindowDimensions();
  const appearance = isDesktop ? appearanceBase : appearanceMobile;
  const [lcmQty, setLcmQty] = useState(1);
  const [urgPinQty, setUrgPinQty] = useState(0);
  const [bizzPinQty, setBizzPinQty] = useState(0);
  const [clientSecret, setClientSecret] = useState<string | null>(null);
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [shippingRates, setShippingRates] = useState<ShippingRates | null>(null);
  const [initError, setInitError] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  const [attempt, setAttempt] = useState(0); // (bumped by "Try again")
  const [stripe, setStripe] = useState(() => stripePromise);
  const stripeFailed = useRef(false);
  const [internationalModalOpen, setInternationalModalOpen] = useState(false);
  const [visitor, setVisitor] = useState<VisitorShipping | null>(null);
  const [missingCountryModalOpen, setMissingCountryModalOpen] = useState(false);
  const [updatingSlug, setUpdatingSlug] = useState<ItemSlug | null>(null);
  const [shipCountry, setShipCountry] = useState<string | null>(null); // picked in the address form
  const [cartError, setCartError] = useState(false);
  // What the buyer has entered that has to outlive a session, should a cart change need a new one:
  // the session is prefilled with the email and address, the promo code is put back, and the phone
  // and terms tick live here rather than in the form.
  const [prefill, setPrefill] = useState<{ email?: string; shippingAddress?: StripeCheckoutContact }>({});
  const [phone, setPhone] = useState("");
  const [termsAgreed, setTermsAgreed] = useState(false);
  const [appliedPromo, setAppliedPromo] = useState<string | null>(null);
  // A ref, not state: nothing renders from it.
  const capturedEmailRef = useRef("");
  const checkoutRef = useRef<StripeCheckoutElementsValue | null>(null);

  const failedRef = useRef(false); // (several things can notice the same failure: it's counted once)
  const failLoad = (why: string) => {
    if (failedRef.current) return;
    failedRef.current = true;
    trackEvent("checkout_error", { error_message: `load_failed: ${why}` });
    setLoadFailed(true);
  };

  useEffect(() => {
    let live = true;
    stripe.catch(() => {
      stripeFailed.current = true;
      if (live) failLoad("stripe_js");
    });
    return () => { live = false; };
  }, [stripe]);

  useEffect(() => {
    // Someone arriving from a recovery email already gave us their address.
    const recovered = takePrefilledEmail();
    if (recovered && !capturedEmailRef.current) capturedEmailRef.current = recovered;
    const email = capturedEmailRef.current;
    let live = true;
    fetch("/.netlify/functions/create-checkout-session", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ items: itemsOf({ lcmQty, urgPinQty, bizzPinQty }), returnUrl: returnUrl(), ...getStoredUtms(), ...(email && { email }) }),
    })
      .then((res) => {
        if (!res.ok) throw new Error("Failed");
        return res.json();
      })
      .then(({ clientSecret: secret, sessionId: sid, shippingRates: rates, visitor: visitorInfo }) => {
        if (!live) return;
        setPrefill(email ? { email } : {});
        setClientSecret(secret);
        setSessionId(sid);
        setShippingRates(rates ?? null);
        setVisitor(visitorInfo ?? null);
        trackEvent("checkout_started");
      })
      .catch(() => {
        if (!live) return;
        trackEvent("checkout_error", { error_message: "session_create_failed" });
        setInitError(true);
      });
    return () => { live = false; };
    // (once, and again on "Try again"; the cart it starts with is whatever it is then)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [attempt]);

  const retry = () => {
    setInitError(false);
    failedRef.current = false;
    setLoadFailed(false);
    setClientSecret(null);
    setSessionId(null);
    // (a Stripe.js that failed to load is asked for again)
    if (stripeFailed.current) {
      stripeFailed.current = false;
      stripePromise = startStripe();
      setStripe(stripePromise);
    }
    setAttempt((n) => n + 1);
  };

  const cart: CartState = { lcmQty, urgPinQty, bizzPinQty };

  const handleUpdateItem = async (slug: ItemSlug, newQty: number) => {
    const next: CartState = {
      lcmQty: slug === "lcm" ? newQty : lcmQty,
      urgPinQty: slug === "urg_pin" ? newQty : urgPinQty,
      bizzPinQty: slug === "bizz_pin" ? newQty : bizzPinQty,
    };
    if (next.lcmQty < 1) return;
    // (nothing changed, nothing to do)
    if (next.lcmQty === lcmQty && next.urgPinQty === urgPinQty && next.bizzPinQty === bizzPinQty) return;

    setUpdatingSlug(slug);
    setCartError(false);
    const items = itemsOf(next);
    try {
      // First choice: change the open session's line items in place, so the promo code, address
      // and card the buyer has entered all stay as they are.
      const checkout = checkoutRef.current;
      let inPlace = false;
      if (checkout && sessionId) {
        try {
          const result = await checkout.runServerUpdate(() =>
            fetch("/.netlify/functions/update-checkout-session", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ sessionId, items }),
            }).then((res) => {
              if (!res.ok) throw new Error(`update failed (${res.status})`);
            })
          );
          inPlace = result.type === "success";
        } catch {
          // (a new session, below)
        }
      }
      if (!inPlace) {
        // Else a new session, carrying what can be carried: the email and shipping address are
        // prefilled, and the promo code is put back once it loads (CartSummary). Card details can't be.
        const email = capturedEmailRef.current || checkout?.email || "";
        const shippingAddress = checkout?.shippingAddress ?? undefined;
        const res = await fetch("/.netlify/functions/create-checkout-session", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ items, returnUrl: returnUrl(), ...getStoredUtms(), ...(email && { email }) }),
        });
        if (!res.ok) throw new Error("Failed to update");
        const { clientSecret: newSecret, sessionId: newSid, shippingRates: newRates } = await res.json();
        setPrefill({ ...(email && { email }), ...(shippingAddress && { shippingAddress }) });
        setClientSecret(newSecret);
        setSessionId(newSid);
        setShippingRates(newRates ?? null);
      }
      const prevQty = slug === "lcm" ? lcmQty : slug === "urg_pin" ? urgPinQty : bizzPinQty;
      const trigger = newQty === 0 ? "remove_item" : prevQty === 0 ? "add_item" : "change_qty";
      trackEvent("checkout_cart_reset", { trigger, item_slug: slug, new_qty: newQty, method: inPlace ? "in_place" : "new_session" });
      setLcmQty(next.lcmQty);
      setUrgPinQty(next.urgPinQty);
      setBizzPinQty(next.bizzPinQty);
    } catch {
      // (the order stays as it was: say so, and they can try again)
      setCartError(true);
    } finally {
      setUpdatingSlug(null);
    }
  };

  const failure = initError ? (
    <LoadError title="Checkout couldn't start" onRetry={retry} className={styles.checkoutFailed}>
      Something went wrong setting up your order. Please try again, and if it keeps happening, let me know.
    </LoadError>
  ) : loadFailed ? (
    <LoadError title="The payment form couldn't load" onRetry={retry} className={styles.checkoutFailed}>
      Check your connection, or turn off any ad or tracker blocker for this page (some block Stripe, who
      handles the payment), then try again.
    </LoadError>
  ) : null;

  return (
    <div className={`content ${styles.buyPage}`}>
      <CheckoutIntro
        line={
          // (a country picked in the form; else the one they seem to be in)
          // (until the session's in, where they are isn't known yet: the line's room is kept, empty)
          !clientSecret
            ? " "
            : shipCountry
              ? shippingLine(shipCountry, shipCountry === "US" || (!!shippingRates?.europe && isEuropeCountry(shipCountry)), !!shippingRates?.europe)
              : shippingLine(visitor?.country ?? null, visitor?.canShip ?? null, !!shippingRates?.europe)
        }
      />
      {/* (the country picked in the form; else the one they seem to be in) */}
      {!!clientSecret && !!shippingRates?.europe && isEuropeCountry(shipCountry ?? visitor?.country ?? "") && (
        <div className={styles.europeAlertTop}>
          <EuropeDelayAlert />
        </div>
      )}
      {visitor?.canShip === false && visitor.country && (
        <ShippingWaitlistNotice country={visitor.country} />
      )}
      <div className={styles.checkoutSection}>
        {failure ?? (clientSecret ? (
          <CheckoutElementsProvider
            key={clientSecret}
            stripe={stripe}
            options={{ clientSecret, elementsOptions: { appearance }, defaultValues: prefill }}
          >
            <CheckoutHandle handle={checkoutRef} />
            <div className={styles.checkoutLayout}>
              <div className={styles.checkoutLeft}>
                <CartSummary
                  cart={cart}
                  onUpdateItem={handleUpdateItem}
                  updatingSlug={updatingSlug}
                  shippingRates={shippingRates}
                  appliedPromo={appliedPromo}
                  onPromo={setAppliedPromo}
                />
                {cartError && (
                  <p className={styles.checkoutError} role="alert">
                    Couldn’t update your order. Please try again.
                  </p>
                )}
                <CartUpsell
                  cart={cart}
                  onUpdateItem={handleUpdateItem}
                  updatingSlug={updatingSlug}
                />
              </div>
              <CheckoutForm
                sessionId={sessionId}
                shippingRates={shippingRates}
                phone={phone}
                onPhone={setPhone}
                termsAgreed={termsAgreed}
                onTermsAgreed={setTermsAgreed}
                onEmailCaptured={(email) => { capturedEmailRef.current = email; }}
                onOpenInternational={() => setInternationalModalOpen(true)}
                onOpenMissingCountry={() => setMissingCountryModalOpen(true)}
                onCountry={setShipCountry}
                onLoadFailed={failLoad}
              />
            </div>
          </CheckoutElementsProvider>
        ) : (
          <div className={styles.checkoutLayout}>
            <div className={styles.checkoutLeft}>
              <div className={styles.cartSummary}>
                <p className={styles.cartSummaryEyebrow}>Your order</p>
                <div className={`${styles.skeletonBlock} ${styles.skeletonField}`} />
                <div className={`${styles.skeletonBlock} ${styles.skeletonField}`} style={{ height: "32px" }} />
                <div className={`${styles.skeletonBlock} ${styles.skeletonField}`} style={{ height: "32px" }} />
                <div className={`${styles.skeletonBlock} ${styles.skeletonField}`} style={{ height: "32px" }} />
              </div>
              <div className={styles.upsellCard}>
                <p className={styles.cartUpsellLabel}>Add to your order</p>
                <div className={`${styles.skeletonBlock} ${styles.skeletonUpsellItem}`} />
                <div className={`${styles.skeletonBlock} ${styles.skeletonUpsellItem}`} />
              </div>
            </div>
            <div className={styles.checkoutFormWrapper}>
              <CheckoutFormSkeleton />
            </div>
          </div>
        ))}
      </div>
      <p className={styles.stripeAttr}>
        <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <rect x="5" y="11" width="14" height="10" rx="2" />
          <path d="M8 11V7a4 4 0 0 1 8 0v4" />
        </svg>
        Payments secured by{" "}
        <a href="https://stripe.com" target="_blank" rel="noreferrer">Stripe</a>
      </p>
      {internationalModalOpen && (
        <InternationalModal onClose={() => setInternationalModalOpen(false)} />
      )}
      {missingCountryModalOpen && (
        <MissingCountryModal
          europeEnabled={!!shippingRates?.europe}
          onClose={() => setMissingCountryModalOpen(false)}
        />
      )}
    </div>
  );
};

export default CheckoutPage;
