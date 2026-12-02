import { createFileRoute, Link, Navigate } from "@tanstack/react-router";
import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { supabase } from "@/integrations/supabase/client";
import { useAuth } from "@/hooks/use-auth";
import { useSignOut } from "@/hooks/use-sign-out";
import { createRefreshQueue } from "@/lib/refresh-queue";
import { ORDER_REFRESH_MS, createOrderAlertTracker, stableRows } from '@/lib/live-updates';
import { LiveMap } from "@/components/LiveMap";
import { WalkieTalkie } from "@/components/WalkieTalkie";
import { ChatPanel } from "@/components/ChatPanel";
import { useChatNotifications } from "@/hooks/useChatNotifications";
import { toast } from "sonner";
import { LogOut, Power, Navigation, Map as MapIcon, X, Wallet, CreditCard, Banknote, Car, Minus, Trash2, Siren, MessageSquare, Mail, FileText, Bluetooth, Languages } from "lucide-react";
import logoVinneTaxi from "@/assets/logo-vinne-taxi-transparent.png";
import limoSide from "@/assets/limo-side-black.png";
import { startBackgroundGeolocation, stopBackgroundGeolocation, initPushNotifications, isNative, initLocalNotifications, showLocalNotification } from "@/lib/native";
import { SOSAlerts } from "@/components/SOSAlerts";
import { TranslatePanel } from "@/components/TranslatePanel";
import { useServerFn } from "@tanstack/react-start";
import { saveDriverPushSubscription } from "@/lib/push.functions";
import { VAPID_PUBLIC_KEY, urlBase64ToUint8Array } from "@/lib/vapid";
import { DriverArrival } from '@/components/DriverArrival';
import { canManageArrival, hasPreviousRide } from '@/lib/arrival';
import { NewOrderModal } from "@/components/NewOrderModal";
import { Button } from "@/components/ui/button";
import { Plus } from "lucide-react";
import { notifyActivity } from '@/lib/activity-notifications.functions';

async function triggerSOS(driverId: string, vehicleId: string | null, notify: (id: string) => Promise<unknown>) {
  if (!window.confirm("Spustit nouzový SOS signál? Upozorní všechny řidiče i dispečera.")) return;
  let lat: number | null = null;
  let lng: number | null = null;
  try {
    const pos = await new Promise<GeolocationPosition>((res, rej) => {
      navigator.geolocation.getCurrentPosition(res, rej, { enableHighAccuracy: true, timeout: 4000 });
    });
    lat = pos.coords.latitude; lng = pos.coords.longitude;
  } catch {}
  const { data, error } = await supabase.from("sos_alerts").insert({
    driver_id: driverId, vehicle_id: vehicleId, lat, lng,
  }).select('id').single();
  if (error) toast.error(error.message); else toast.success("🚨 SOS odesláno");
  if (data) void notify(data.id).catch(() => console.warn('Upozornění SOS se nepodařilo odeslat'));
}



export const Route = createFileRoute("/_authenticated/driver")({
  head: () => ({ meta: [
    { title: "Řidič | Vinné Taxi" },
    { name: "description", content: "Zakázky a jízdy řidiče Vinné Taxi." },
    { property: "og:title", content: "Řidič | Vinné Taxi" },
    { property: "og:description", content: "Zakázky a jízdy řidiče Vinné Taxi." },
    { property: "og:type", content: "website" },
    { name: "twitter:card", content: "summary_large_image" },
  ] }),
  component: DriverPage,
});

interface Order {
  id: string;
  pickup_address: string;
  destination: string | null;
  scheduled_time: string | null;
  passengers: number;
  notes: string | null;
  customer_phone: string | null;
  status: string;
  assigned_driver_id: string | null;
  assigned_driver_ids: string[] | null;
  released: boolean;
  priority: boolean;
  vehicle_type: string | null;
  source?: string | null;
  estimated_price?: number | null;
  estimated_distance_km?: number | null;
  driver_arrived_at?: string | null;
  tracking_code?: string | null;
  manual_arrival_at?: string | null;
  pickup_departed_at?: string | null;

  created_at: string;
}

/** Zvýrazněný štítek typu vozidla u zakázky — stejný styl jako u dispečera. */
function VehicleBadge({ type }: { type: string | null }) {
  if (!type) return null;
  if (type === "limo" || type === "vip_limuzina") {
    return (
      <span className="inline-flex items-center gap-1 align-middle">
        {" · "}
        <img src={limoSide} alt="Limuzína" loading="lazy" width={1024} height={512}
          className="h-3.5 w-auto shrink-0 object-contain drop-shadow" />
        LIMUZÍNA
      </span>
    );
  }
  if (type === "vip_tesla" || type === "tesla") {
    return (
      <span className="inline-block ml-1 align-middle px-1.5 py-0.5 border border-cyan-300 text-cyan-200 bg-cyan-400/15 text-[10px] font-bold tracking-wide">
        ⚡ VIP TESLA
      </span>
    );
  }
  if (type === "van" || type === "dodavka") {
    return <span className="ml-1 align-middle"> · 🚐 DODÁVKA</span>;
  }
  if (type === "osobni" || type === "car") {
    return <span className="ml-1 align-middle"> · 🚗 OSOBNÍ</span>;
  }
  return null;
}

// Sort by scheduled time ascending (earliest first); fall back to created_at.
function sortByTimeAsc(a: Order, b: Order): number {
  const ta = a.scheduled_time ? new Date(a.scheduled_time).getTime() : new Date(a.created_at).getTime();
  const tb = b.scheduled_time ? new Date(b.scheduled_time).getTime() : new Date(b.created_at).getTime();
  return ta - tb;
}

interface Ride {
  id: string;
  amount: number;
  payment_method: "cash" | "card" | "invoice";
  pickup_address: string | null;
  destination: string | null;
  completed_at: string;
  plate?: string | null;
}

const PM_LABEL = (m: string) => m === "cash" ? "HOTOVĚ" : m === "card" ? "KARTOU" : "FAKTURA/QR";
const PM_SHORT = (m: string) => m === "cash" ? "HOT" : m === "card" ? "KAR" : "FAK";


interface Payout {
  id: string;
  amount: number;
  reason: string;
  created_at: string;
}

const STATUS_LABEL: Record<string, string> = {
  pending: "ČEKÁ", assigned: "PŘIŘAZENO", accepted: "PŘIJATO",
  in_progress: "JEDE", completed: "HOTOVO", cancelled: "ZRUŠENO",
};

// Cinkot sklenicek – Web Audio API
function playClinkOnce(delayMs = 0): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(() => {
      try {
        const Ctx = (window.AudioContext || (window as any).webkitAudioContext);
        if (!Ctx) return resolve();
        const ctx = new Ctx();
        const now = ctx.currentTime;
        const tones = [
          { f: 2400, t: 0 },
          { f: 1800, t: 0.06 },
          { f: 3200, t: 0.12 },
        ];
        tones.forEach(({ f, t }) => {
          const osc = ctx.createOscillator();
          const gain = ctx.createGain();
          osc.type = "triangle";
          osc.frequency.setValueAtTime(f, now + t);
          gain.gain.setValueAtTime(0.0001, now + t);
          gain.gain.exponentialRampToValueAtTime(0.35, now + t + 0.01);
          gain.gain.exponentialRampToValueAtTime(0.0001, now + t + 0.5);
          osc.connect(gain).connect(ctx.destination);
          osc.start(now + t);
          osc.stop(now + t + 0.55);
        });
        setTimeout(() => { ctx.close().catch(() => {}); resolve(); }, 800);
      } catch (e) {
        console.warn("playClink failed", e);
        resolve();
      }
    }, delayMs);
  });
}

function speakNewRide(): Promise<void> {
  return new Promise((resolve) => {
    try {
      const synth = window.speechSynthesis;
      if (!synth) return resolve();
      synth.cancel();
      const u = new SpeechSynthesisUtterance("Nová jízda");
      u.lang = "cs-CZ";
      u.rate = 1; u.pitch = 1; u.volume = 1;
      const voices = synth.getVoices();
      const cz = voices.find(v => v.lang?.toLowerCase().startsWith("cs"));
      if (cz) u.voice = cz;
      u.onend = () => resolve();
      u.onerror = () => resolve();
      synth.speak(u);
      setTimeout(() => resolve(), 2500);
    } catch { resolve(); }
  });
}

// Sekvence: cinkání → "Nová jízda" → cinkání
async function playNewOrderAlert() {
  await playClinkOnce(0);
  await speakNewRide();
  await playClinkOnce(150);
}

function DriverPage() {
  const notifyActivityFn = useServerFn(notifyActivity);
  const { user, role, loading, dispatchAccess } = useAuth();
  const { signOut, signingOut } = useSignOut();
  const [updatingOrder, setUpdatingOrder] = useState<string | null>(null);
  const updatingOrderRef = useRef<string | null>(null);
  const orderRevision = useRef(0);
  const [showNewOrder, setShowNewOrder] = useState(false);
  const isHelper = dispatchAccess === "helper";
  const [helperDrivers, setHelperDrivers] = useState<{ id: string; call_sign: string; full_name: string }[]>([]);
  const [helperPick, setHelperPick] = useState<Record<string, string>>({});
  const [helperBusy, setHelperBusy] = useState<string | null>(null);
  useEffect(() => {
    if (!isHelper) { setHelperDrivers([]); return; }
    let stale = false;
    supabase.rpc("helper_list_drivers").then(({ data }) => { if (!stale) setHelperDrivers(data ?? []); });
    return () => { stale = true; };
  }, [isHelper]);
  const helperAssign = async (orderId: string) => {
    const driverId = helperPick[orderId];
    if (!driverId) { toast.error("Vyberte řidiče"); return; }
    setHelperBusy(orderId); orderRevision.current++;
    const { data, error } = await supabase.rpc("helper_assign_order", { _order_id: orderId, _driver_id: driverId });
    orderRevision.current++; setHelperBusy(null);
    if (error || !data) { toast.error("Přidělení se nepovedlo. Zakázka už není volná."); return; }
    if (driverId !== user?.id) setOrders(rows => rows.filter(row => row.id !== orderId));
    toast.success("▸ PŘIDĚLENO");
  };
  const helperRelease = async (orderId: string) => {
    setHelperBusy(orderId); orderRevision.current++;
    const { data, error } = await supabase.rpc("helper_release_order", { _order_id: orderId });
    orderRevision.current++; setHelperBusy(null);
    if (error || !data) { toast.error("Uvolnění se nepovedlo."); return; }
    setOrders(rows => rows.map(row => row.id === orderId ? { ...row, released: true } : row));
    toast.success("▸ UVOLNĚNO PRO ŘIDIČE");
  };
  const [online, setOnline] = useState(false);
  const [busy, setBusy] = useState(false);
  const [callSign, setCallSign] = useState("—");
  const [orders, setOrders] = useState<Order[]>([]);
  const [rides, setRides] = useState<Ride[]>([]);
  const [payouts, setPayouts] = useState<Payout[]>([]);
  const [showMap, setShowMap] = useState(false);
  const [showTranslate, setShowTranslate] = useState(false);
  const [walkieOpen, setWalkieOpen] = useState(false);
  const [chatOpen, setChatOpen] = useState(false);
  const [activeChatThread, setActiveChatThread] = useState<string | null>(null);
  const chatNotif = useChatNotifications({
    userId: user?.id ?? null,
    role: "driver",
    chatOpen,
    activeThread: activeChatThread,
  });
  const [showRides, setShowRides] = useState(false);
  const [completing, setCompleting] = useState<Order | null>(null);
  const [vehicles, setVehicles] = useState<{ id: string; plate: string; car_type: string }[]>([]);
  const [vehicleId, setVehicleId] = useState<string | null>(null);
  const watchIdRef = useRef<number | null>(null);
  const lastSentRef = useRef<number>(0);
  const wakeLockRef = useRef<any>(null);

  const savePushSubFn = useServerFn(saveDriverPushSubscription);

  useEffect(() => {
    if (!user) return;
    supabase.from("profiles").select("call_sign").eq("id", user.id).maybeSingle()
      .then(({ data }) => { if (data?.call_sign) setCallSign(data.call_sign); });
    supabase.from("driver_locations").select("online,busy,vehicle_id").eq("driver_id", user.id).maybeSingle()
      .then(({ data }) => { setOnline(!!data?.online); setBusy(!!data?.busy); setVehicleId((data as any)?.vehicle_id ?? null); });
    supabase.from("vehicles").select("id,plate,car_type").eq("active", true).order("plate")
      .then(({ data }) => setVehicles((data ?? []) as any));
    // Vyžádej povolení desktop notifikací
    try {
      if ("Notification" in window && Notification.permission === "default") {
        Notification.requestPermission().catch(() => {});
      }
    } catch {}

    // Web Push: zaregistruj service worker a přihlas k odběru notifikací.
    (async () => {
      try {
        if (isNative() || !("serviceWorker" in navigator) || !("PushManager" in window)) return;
        let perm = Notification.permission;
        if (perm === "default") perm = await Notification.requestPermission();
        if (perm !== "granted") return;
        const reg = await navigator.serviceWorker.register("/sw-push.js");
        await navigator.serviceWorker.ready;
        let sub = await reg.pushManager.getSubscription();
        if (!sub) {
          sub = await reg.pushManager.subscribe({
            userVisibleOnly: true,
            applicationServerKey: urlBase64ToUint8Array(VAPID_PUBLIC_KEY) as BufferSource,
          });
        }
        const json: any = sub.toJSON();
        await savePushSubFn({
          data: {
            endpoint: json.endpoint,
            p256dh: json.keys?.p256dh,
            auth: json.keys?.auth,
            user_agent: navigator.userAgent.slice(0, 500),
          },
        });
      } catch (e) {
        console.warn("Push subscribe failed", e);
      }
    })();
  }, [user, savePushSubFn]);

  const selectVehicle = async (id: string | null) => {
    if (!user) return;
    setVehicleId(id);
    const { error } = await supabase.from("driver_locations").update({ vehicle_id: id }).eq("driver_id", user.id);
    if (error) toast.error(error.message);
    else {
      const v = vehicles.find((x) => x.id === id);
      toast.success(id && v ? `▸ AUTO: ${v.plate}` : "▸ Auto zrušeno");
    }
  };

  useEffect(() => {
    if (!user) return;
    const findNewOrders = createOrderAlertTracker(user.id);
    const queue = createRefreshQueue(async signal => {
      const revision = orderRevision.current;
      const { data, error } = await supabase.from("orders")
        .select("*")
        .or(`assigned_driver_id.eq.${user.id},status.eq.pending,assigned_driver_ids.cs.{${user.id}}`)
        .not("status", "in", "(completed,cancelled)")
        .order('created_at')
        .abortSignal(signal);
      if (!signal.aborted && revision === orderRevision.current && data) {
        const rows = data as Order[];
        for (const row of findNewOrders(rows)) {
          void playNewOrderAlert();
          const title = row.priority ? '🚨 URGENTNÍ ZAKÁZKA' : '▸ NOVÁ ZAKÁZKA';
          toast.success(title, { description: row.pickup_address, duration: row.priority ? 15000 : 8000 });
          if (isNative()) void showLocalNotification(title, row.pickup_address);
          else try {
            if ('Notification' in window && Notification.permission === 'granted') new Notification(title, { body: row.pickup_address });
          } catch {}
        }
        setOrders(previous => stableRows(previous, rows));
      }
      if (error && !signal.aborted) console.warn("Načtení zakázek selhalo", error);
    });
    const load = queue.refresh;
    load();
    // Inicializace nativních notifikací HNED (nezávisle na online stavu)
    if (isNative()) {
      initPushNotifications(user.id);
      initLocalNotifications();
    }
    // Small confirmed reads replace the broad realtime order subscription.
    const poll = window.setInterval(() => {
      if (document.visibilityState === 'visible') void queue.poll();
    }, ORDER_REFRESH_MS);
    // Po návratu aplikace do popředí okamžitě stáhnout čerstvá data
    const onVisible = () => {
      if (document.visibilityState === "visible") {
        void load();
        void initPushNotifications(user.id);
      }
    };
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("focus", onVisible);
    return () => {
      queue.dispose();
      window.clearInterval(poll);
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("focus", onVisible);
    };
  }, [user]);


  const loadRides = async (signal?: AbortSignal) => {
    if (!user) return;
    const { data } = await supabase.from("rides")
      .select("id,amount,payment_method,pickup_address,destination,completed_at,plate")
      .eq("driver_id", user.id)
      .order("completed_at", { ascending: false }).abortSignal(signal ?? new AbortController().signal);
    if (data && !signal?.aborted) setRides(data as Ride[]);
  };

  const loadPayouts = async (signal?: AbortSignal) => {
    if (!user) return;
    const { data } = await supabase.from("cash_payouts")
      .select("id,amount,reason,created_at")
      .eq("driver_id", user.id)
      .order("created_at", { ascending: false }).abortSignal(signal ?? new AbortController().signal);
    if (data && !signal?.aborted) setPayouts(data as Payout[]);
  };

  useEffect(() => {
    const queue = createRefreshQueue(async signal => { await Promise.all([loadRides(signal), loadPayouts(signal)]); });
    const refresh = () => { if (document.visibilityState === "visible") void queue.refresh(); };
    refresh();
    const poll = window.setInterval(refresh, 15000);
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => { queue.dispose(); window.clearInterval(poll); window.removeEventListener("focus", refresh); document.removeEventListener("visibilitychange", refresh); };
  }, [user]);

  // Geolocation streaming + Wake Lock to keep tracking when screen would otherwise sleep
  useEffect(() => {
    if (!user) return;

    const stopWatch = () => {
      if (watchIdRef.current !== null) {
        navigator.geolocation.clearWatch(watchIdRef.current);
        watchIdRef.current = null;
      }
    };

    const startWatch = () => {
      if (!navigator.geolocation) { toast.error("Geolokace není dostupná"); return; }
      stopWatch();
      watchIdRef.current = navigator.geolocation.watchPosition(
        async (pos) => {
          const now = Date.now();
          // Send every fresh GPS sample, capped at 2×/s. Most phones provide
          // native fixes once per second, but faster samples no longer get lost.
          if (now - lastSentRef.current < 500) return;
          lastSentRef.current = now;
          await supabase.from("driver_locations").upsert({
            driver_id: user.id,
            lat: pos.coords.latitude,
            lng: pos.coords.longitude,
            heading: pos.coords.heading ?? null,
            speed: pos.coords.speed ?? null,
            online: true,
             updated_at: new Date().toISOString(),
          });
        },
        (err) => { console.error(err); },
        { enableHighAccuracy: true, maximumAge: 0, timeout: 15000 },
      );

    };

    const requestWakeLock = async () => {
      try {
        // @ts-ignore - wakeLock not in all TS libs
        if (navigator.wakeLock?.request) {
          // @ts-ignore
          wakeLockRef.current = await navigator.wakeLock.request("screen");
          wakeLockRef.current?.addEventListener?.("release", () => {
            wakeLockRef.current = null;
          });
        }
      } catch (e) {
        console.warn("WakeLock selhal", e);
      }
    };

    const releaseWakeLock = async () => {
      try { await wakeLockRef.current?.release?.(); } catch {}
      wakeLockRef.current = null;
    };

    if (!online) {
      stopWatch();
      releaseWakeLock();
      stopBackgroundGeolocation();
      return;
    }

    // Android already supplies GPS through the background plugin. Running the
    // browser watcher as well duplicates writes and permission prompts.
    if (!isNative()) startWatch();
    requestWakeLock();
    // Nativní APK (Capacitor): spustit sledování polohy na pozadí.
    if (isNative()) {
      startBackgroundGeolocation(user.id);
      initPushNotifications(user.id);
      initLocalNotifications();
    }


    // When the tab/screen returns from background, re-acquire wake lock
    // and restart the geolocation watcher (browsers often pause it when hidden).
    const onVisibility = () => {
      if (document.visibilityState === "visible") {
        if (!wakeLockRef.current) requestWakeLock();
        if (!isNative()) startWatch();
      }
    };
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("focus", onVisibility);

    // Periodic ping: re-send last known location and keep the row alive even
    // if watchPosition is throttled in the background.
    const keepAlive = window.setInterval(() => {
      if (isNative() || !navigator.geolocation) return;
      navigator.geolocation.getCurrentPosition(
        async (pos) => {
          lastSentRef.current = Date.now();
          await supabase.from("driver_locations").upsert({
            driver_id: user.id,
            lat: pos.coords.latitude,
            lng: pos.coords.longitude,
            heading: pos.coords.heading ?? null,
            speed: pos.coords.speed ?? null,
            online: true,
             updated_at: new Date().toISOString(),
          });
        },
        () => {},
        { enableHighAccuracy: true, maximumAge: 10000, timeout: 15000 },
      );
    }, 15000);

    return () => {
      stopWatch();
      releaseWakeLock();
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("focus", onVisibility);
      window.clearInterval(keepAlive);
      void stopBackgroundGeolocation();
    };
  }, [user, online]);

  const toggleOnline = async () => {
    if (!user) return;
    const next = !online;
    setOnline(next);
    await supabase.from("driver_locations").upsert({ driver_id: user.id, online: next });
    toast.success(next ? "▸ ONLINE" : "▸ OFFLINE");
  };

  const toggleBusy = async () => {
    if (!user) return;
    const next = !busy;
    setBusy(next);
    await supabase.from("driver_locations").upsert({ driver_id: user.id, busy: next, online });
    toast.success(next ? "▸ OBSAZENO" : "▸ VOLNÝ");
  };

  const setBusyAuto = async (next: boolean) => {
    if (!user) return;
    setBusy(next);
    await supabase.from("driver_locations").upsert({ driver_id: user.id, busy: next, online });
  };

  const setOrderStatus = async (id: string, status: "accepted" | "in_progress") => {
    if (updatingOrderRef.current) return;
    updatingOrderRef.current = id;
    setUpdatingOrder(id);
    orderRevision.current++;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 10_000);
    try {
      const { data, error } = await supabase.from("orders").update({ status }).eq("id", id)
        .eq("released", true).select().abortSignal(controller.signal).maybeSingle();
      if (error) throw error;
      if (!data) { toast.error("Zakázka již není dostupná nebo je zamčená."); return; }
      orderRevision.current++;
      setOrders(rows => rows.map(row => row.id === id ? { ...row, ...data } : row));
      if (status === "accepted") { toast.success("▸ ZAKÁZKA PŘIJATA"); void setBusyAuto(true); }
    } catch { toast.error("Změna se nepotvrdila. Zkontrolujte připojení a stav zakázky."); }
    finally { clearTimeout(timeout); updatingOrderRef.current = null; setUpdatingOrder(null); }
  };

  /** Řidič je na místě vyzvednutí – zákazníkovi se v aplikaci zobrazí "Váš řidič dorazil". */
  const markArrived = async (id: string) => {
    const { error } = await supabase
      .from("orders")
      .update({ driver_arrived_at: new Date().toISOString() } as any)
      .eq("id", id);
    if (error) { toast.error(error.message); return; }
    orderRevision.current++;
    setOrders(rows => rows.map(row => row.id === id ? { ...row, driver_arrived_at: new Date().toISOString() } : row));
    toast.success("▸ ZÁKAZNÍK INFORMOVÁN: JSTE NA MÍSTĚ");
  };

  const acceptPending = async (id: string) => {
    if (!user || updatingOrderRef.current) return;
    updatingOrderRef.current = id;
    setUpdatingOrder(id);
    orderRevision.current++;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 10_000);
    try {
      const { data, error } = await supabase.from("orders")
        .update({ assigned_driver_id: user.id, status: "accepted" })
        .eq("id", id).eq("status", "pending").eq("released", true)
        .select().abortSignal(controller.signal).maybeSingle();
      if (error) throw error;
      if (!data) { toast.error("Zakázka je zamčená nebo ji už vzal někdo jiný"); return; }
      orderRevision.current++;
      setOrders(rows => rows.map(row => row.id === id ? { ...row, ...data } : row));
      toast.success("▸ ZAKÁZKA TVOJE");
      void setBusyAuto(true);
    } catch { toast.error("Přijetí se nepotvrdilo. Zkontrolujte připojení a stav zakázky."); }
    finally { clearTimeout(timeout); updatingOrderRef.current = null; setUpdatingOrder(null); }
  };

  const submitCompletion = async (amount: number, method: "cash" | "card" | "invoice") => {
    if (!user || !completing) return;
    const o = completing;
    const { error: insErr } = await supabase.from("rides").insert({
      order_id: o.id,
      driver_id: user.id,
      amount,
      payment_method: method,
      pickup_address: o.pickup_address,
      destination: o.destination,
      plate: vehicles.find(v => v.id === vehicleId)?.plate ?? null,
    });
    if (insErr) { toast.error(insErr.message); return; }
    const { error: updErr } = await supabase.from("orders").update({ status: "completed" }).eq("id", o.id);
    if (updErr) { toast.error(updErr.message); return; }
    toast.success(`▸ DOKONČENO · ${amount} Kč ${PM_LABEL(method)}`);
    setCompleting(null);
    await loadRides();
    // Auto-uvolnit, pokud nejsou další aktivní zakázky
    const stillActive = orders.some(x => x.id !== o.id && x.assigned_driver_id === user.id && x.status !== "completed" && x.status !== "cancelled");
    if (!stillActive) await setBusyAuto(false);
  };

  const totals = useMemo(() => {
    const cashRaw = rides.filter(r => r.payment_method === "cash").reduce((s, r) => s + Number(r.amount), 0);
    const card = rides.filter(r => r.payment_method === "card").reduce((s, r) => s + Number(r.amount), 0);
    const invoice = rides.filter(r => r.payment_method === "invoice").reduce((s, r) => s + Number(r.amount), 0);
    const payoutsTotal = payouts.reduce((s, p) => s + Number(p.amount), 0);
    return { cash: cashRaw - payoutsTotal, card, invoice, total: cashRaw + card + invoice - payoutsTotal, count: rides.length, payoutsTotal };
  }, [rides, payouts]);


  if (loading) return null;
  if (role && role !== "driver") return <Navigate to="/dispatcher" />;

  const isMine = (o: Order) => o.assigned_driver_id === user?.id || (Array.isArray(o.assigned_driver_ids) && !!user && o.assigned_driver_ids.includes(user.id));
  const myOrders = orders
    .filter((o) => isMine(o) && o.status !== "completed" && o.status !== "cancelled")
    .sort(sortByTimeAsc);
  const pending = orders
    .filter((o) => o.status === "pending" && !o.assigned_driver_id && !isMine(o))
    .sort(sortByTimeAsc);

  return (
    <div className="min-h-screen flex flex-col">
      <SOSAlerts currentUserId={user?.id} isDispatcher={false} />
      <header className="border-b border-primary/40 px-3 pt-3 pb-2">
        <div className="flex justify-center -mx-3">
          <img
            src={logoVinneTaxi}
            alt="VINNÉ TAXI"
            className="h-10 sm:h-12 w-full object-contain"
          />
        </div>
        <div className="text-center">
          <div className="text-xl text-primary glow-text font-display">▸ {callSign}</div>
          <div className="text-[10px] text-muted-foreground">{dispatchAccess === "helper" ? "POMOCNÝ DISPEČER · ŘIDIČ" : "ŘIDIČ"}</div>
          {dispatchAccess === "helper" && <Button type="button" className="mt-2 mx-2" onClick={() => setShowNewOrder(true)}><Plus /> NOVÁ ZAKÁZKA</Button>}
          <Button variant="outline" onClick={signOut} disabled={signingOut} className="mt-1 border-2 border-primary px-5 py-2.5 text-sm hover:bg-primary/10 inline-flex items-center gap-2">
            <LogOut className="w-5 h-5" /> {signingOut ? "ODHLAŠUJI…" : "ODHLÁSIT"}
          </Button>
          <Link
            to="/taxametr"
            className="ml-2 mt-1 border-2 border-primary/60 px-4 py-2 text-sm font-bold inline-flex items-center gap-2 hover:bg-primary/10"
            title="Diagnostika taxametru přes Bluetooth"
          >
            <Bluetooth className="w-5 h-5" /> TAXAMETR
          </Link>
          <button
            onClick={() => user && triggerSOS(user.id, vehicleId, id => notifyActivityFn({ data: { kind: 'sos', id } }))}
            className="ml-2 mt-1 border-2 border-primary px-4 py-2 text-sm font-bold inline-flex items-center gap-2 bg-black hover:bg-primary/10"
            title="Spustit nouzový signál"
          >
            <Siren className="w-5 h-5" style={{ color: "#ff1a1a", filter: "drop-shadow(0 0 4px #ff1a1a)" }} />
            <span className="text-red-500">SOS</span>
          </button>
          <button
            onClick={() => setWalkieOpen((v) => !v)}
            className="ml-2 mt-1 border-2 px-4 py-2 text-sm font-bold inline-flex items-center gap-2"
            style={{ borderColor: "#2563eb", backgroundColor: "#2563eb", color: "#ffffff" }}
            title="Vysílačka"
          >
            <Siren className="w-5 h-5" style={{ color: "#ffffff" }} />
            <span>VYSÍLAČKA</span>
          </button>
        </div>

        <div className="mt-0.5 flex items-center justify-center gap-2 flex-wrap">
          <button onClick={toggleOnline}
            className={`border px-4 py-2 text-sm font-bold flex items-center gap-2 ${
              online ? "border-primary bg-primary text-primary-foreground glow" : "border-muted-foreground text-muted-foreground"
            }`}>
            <Power className="w-4 h-4" /> {online ? "ONLINE" : "OFFLINE"}
          </button>
          <button onClick={toggleBusy} disabled={!online}
            className={`border px-4 py-2 text-sm font-bold ${
              busy ? "border-amber-warn bg-amber-warn text-black" : "border-primary/60 text-primary"
            } disabled:opacity-40`}>
            {busy ? "OBSAZENO" : "VOLNÝ"}
          </button>
          {dispatchAccess !== "helper" && <button onClick={() => setShowMap(true)}
            className="border-2 border-primary px-4 py-2 text-sm font-bold flex items-center gap-2 hover:bg-primary/10">
            <MapIcon className="w-4 h-4" /> MAPA
          </button>}
          <button onClick={() => setShowTranslate(true)}
            className="border-2 border-primary px-4 py-2 text-sm font-bold flex items-center gap-2 hover:bg-primary/10"
            title="Překladač pro komunikaci se zákazníkem">
            <Languages className="w-4 h-4" /> PŘEKLADAČ
          </button>
        </div>
        <div className="mt-1 flex justify-center items-center gap-2 flex-wrap">
          <button onClick={() => setShowRides(true)}
            className="border-2 border-primary bg-primary text-primary-foreground glow px-5 py-2 text-sm font-bold flex items-center gap-2">
            <Wallet className="w-4 h-4" /> MOJE JÍZDY · {totals.total.toFixed(0)} Kč
          </button>
          <label className="border-2 border-primary px-3 py-2 text-sm font-bold flex items-center gap-2 hover:bg-primary/10 cursor-pointer">
            <Car className="w-4 h-4" />
            <select
              value={vehicleId ?? ""}
              onChange={(e) => selectVehicle(e.target.value || null)}
              className="bg-black text-primary text-sm font-bold border-0 outline-none cursor-pointer"
            >
              <option value="">— AUTO —</option>
              {vehicles.map((v) => (
                <option key={v.id} value={v.id}>
                  {v.plate}{v.car_type ? ` · ${v.car_type}` : ""}
                </option>
              ))}
            </select>
          </label>
          <button
            onClick={() => setChatOpen(true)}
            className={`relative border-2 px-4 py-2 text-sm font-bold inline-flex items-center gap-2 ${chatNotif.totalUnread > 0 ? "chat-blink-blue" : ""}`}
            style={
              chatNotif.totalUnread > 0
                ? { borderColor: "#2563eb", backgroundColor: "#2563eb", color: "#ffffff" }
                : { borderColor: "#16a34a", backgroundColor: "#16a34a", color: "#ffffff" }
            }
            title="Chat s dispečerem"
          >
            {chatNotif.totalUnread > 0 ? <Mail className="w-4 h-4" /> : <MessageSquare className="w-4 h-4" />} CHAT
            {chatNotif.totalUnread > 0 && (
              <span className="absolute -top-2 -right-2 bg-cyan-300 text-black text-[10px] font-black rounded-full w-5 h-5 flex items-center justify-center border-2 border-black">
                {chatNotif.totalUnread}
              </span>
            )}
          </button>
        </div>
      </header>


      {showNewOrder && dispatchAccess === "helper" && user && <NewOrderModal helper userId={user.id} onClose={() => setShowNewOrder(false)} />}
      {showMap && dispatchAccess !== "helper" && (
        <div className="fixed inset-0 z-[1500] bg-black flex flex-col">
          <div className="border-b border-primary/40 p-3 flex items-center justify-between">
            <div className="font-display text-primary text-sm">▸ MAPA</div>
            <button onClick={() => setShowMap(false)} className="border border-primary/60 px-2 py-1 text-xs hover:border-primary flex items-center gap-1">
              <X className="w-3 h-3" /> ZAVŘÍT
            </button>
          </div>
          <div className="flex-1 relative">
            <LiveMap showOrders followDriverId={user?.id} showDriverList={false} selfOnlyDriverId={user?.id} />
          </div>
        </div>
      )}

      <div className="flex-1 overflow-y-auto p-3 space-y-3 pb-28">
        {myOrders.length > 0 && (
          <section>
            <h2 className="font-display text-primary text-sm mb-2">▸ MOJE JÍZDA ({myOrders.length})</h2>
            {myOrders.map((o) => (
              <div key={o.id} className={`p-3 mb-2 border-2 backdrop-blur-[2px] ${o.source === 'customer' ? 'border-customer-order bg-customer-order/10' : 'border-primary bg-neutral-500/45 glow'}`}>
                {o.source === 'customer' && <div className="text-[10px] font-bold text-customer-order mb-1">🟣 OBJEDNÁVKA ZÁKAZNÍK</div>}
                <div className="flex items-start justify-between gap-2">
                  <div className="text-primary font-bold flex-1 min-w-0">▸ {o.pickup_address}</div>
                  {o.priority && (
                    <span className="text-[10px] px-1.5 py-0.5 border border-destructive text-destructive font-bold blink shrink-0">🚨 URGENT</span>
                  )}
                </div>
                {o.destination && <div className="text-primary font-bold">→ {o.destination}</div>}

                <div className="text-sm text-primary mt-1.5 font-medium">
                  {o.scheduled_time ? `⏱ ${new Date(o.scheduled_time).toLocaleString("cs-CZ", { dateStyle: "short", timeStyle: "short" })}` : "⏱ HNED"}
                  {" · "}👥 {o.passengers}
                  <VehicleBadge type={o.vehicle_type} />
                </div>
                {o.estimated_price != null && (
                  <div className="text-sm font-bold text-purple-200 mt-1">
                    💰 CENA: {Math.round(Number(o.estimated_price))} Kč
                    {o.estimated_distance_km != null ? ` · ${Number(o.estimated_distance_km).toFixed(1)} km` : ""}
                  </div>
                )}
                {o.notes && <div className="text-xs text-amber-warn mt-1">⚠ {o.notes}</div>}
                <div className="text-[10px] mt-1">STAV: {STATUS_LABEL[o.status]}</div>
                <div className="text-[10px] text-muted-foreground mt-0.5">
                  🕒 VYTVOŘENO: {new Date(o.created_at).toLocaleString("cs-CZ", { dateStyle: "short", timeStyle: "short" })}
                </div>

                {!o.released ? (
                  <div className="mt-2 w-full border border-amber-warn text-amber-warn py-2 text-xs text-center font-bold">
                    🔒 ČEKÁ NA UVOLNĚNÍ DISPEČEREM
                  </div>
                ) : (
                  <>
                    {o.customer_phone && (
                      <>
                        <a
                          href={`tel:${o.customer_phone}`}
                          className="mt-2 w-full border border-primary text-primary py-2 text-sm flex items-center justify-center gap-2 hover:bg-primary hover:text-primary-foreground"
                        >
                          📞 ZAVOLAT ZÁKAZNÍKOVI · {o.customer_phone}
                        </a>
                        <a
                          href={`sms:${o.customer_phone}?body=${encodeURIComponent(
                            "Dobrý den, Váš řidič z Vinného Taxi je na cestě k vám." +
                              (o.tracking_code
                                ? `\nJízdu můžete sledovat v aplikaci: https://vino-ride-connect.lovable.app/jizda/${o.tracking_code}`
                                : "") +
                              "\n\nHello, your Vinné Taxi driver is on the way to you." +
                              (o.tracking_code
                                ? `\nYou can track your ride: https://vino-ride-connect.lovable.app/jizda/${o.tracking_code}`
                                : "")
                          )}`}

                          className="mt-2 w-full border border-primary text-primary py-2 text-sm flex items-center justify-center gap-2 hover:bg-primary hover:text-primary-foreground"
                        >
                          <MessageSquare className="w-4 h-4" /> POSLAT SMS ZÁKAZNÍKOVI
                        </a>
                      </>
                    )}
                    <div className="mt-2 flex gap-2 flex-wrap">
                      {o.status === "assigned" && (
                        <Button variant="outline" size="sm" disabled={updatingOrder !== null} onClick={() => setOrderStatus(o.id, "accepted")}>{updatingOrder === o.id ? "PŘIJÍMÁM…" : "▸ PŘIJMOUT"}</Button>
                      )}
                      {(o.status === "accepted" || o.status === "assigned") && (o.source !== 'customer' || o.driver_arrived_at) && (
                        <button onClick={() => setOrderStatus(o.id, "in_progress")} className="border border-amber-warn text-amber-warn px-3 py-1 text-xs">▸ JEDU</button>
                      )}
                      {(o.status === "accepted" || o.status === "assigned") && (
                        o.driver_arrived_at ? (
                          <span className="border border-primary text-primary px-3 py-1 text-xs font-bold">✓ NA MÍSTĚ</span>
                        ) : (
                          <button onClick={() => markArrived(o.id)} className="border-2 border-blue-400 text-blue-200 bg-blue-500/20 px-3 py-1 text-xs font-bold">📍 JSEM NA MÍSTĚ</button>
                        )
                      )}
                      {(o.status === "accepted" || o.status === "in_progress" || o.status === "assigned") && (
                        <button onClick={() => setCompleting(o)} className="border border-primary px-3 py-1 text-xs bg-primary text-primary-foreground">▸ DOKONČIT</button>
                      )}
                      {o.status !== "in_progress" && (
                        <a
                          href={`https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(o.pickup_address)}&travelmode=driving`}
                          target="_blank" rel="noopener noreferrer"
                          className="ml-auto border border-primary px-3 py-1 text-xs hover:bg-primary hover:text-primary-foreground flex items-center gap-1"
                        >
                          <Navigation className="w-3 h-3" /> K ZÁKAZNÍKOVI
                        </a>
                      )}
                      {o.status === "in_progress" && o.destination && (
                        <a
                          href={`https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(o.destination)}&travelmode=driving`}
                          target="_blank" rel="noopener noreferrer"
                          className="ml-auto border border-amber-warn text-amber-warn px-3 py-1 text-xs hover:bg-amber-warn hover:text-black flex items-center gap-1"
                        >
                          <Navigation className="w-3 h-3" /> DO CÍLE
                        </a>
                      )}
                      {o.status === "in_progress" && !o.destination && (
                        <span className="ml-auto text-[10px] text-muted-foreground self-center">Cíl nezadán</span>
                      )}
                    </div>
                    {user && canManageArrival(o, user.id) && <DriverArrival
                      id={o.id} manualAt={o.manual_arrival_at} departedAt={o.pickup_departed_at}
                      previousRide={hasPreviousRide(orders, o.id, user.id)}
                      onSaved={values => setOrders(current => current.map(row => row.id === o.id ? { ...row, ...values } : row))}
                    />}
                  </>
                )}
              </div>
            ))}
          </section>
        )}

        <section>
          <h2 className="font-display text-primary text-sm mb-2">▸ VOLNÉ ZAKÁZKY ({pending.length})</h2>
          {pending.map((o) => (
            <div key={o.id} className={`p-3 mb-2 border-2 backdrop-blur-[2px] ${o.source === 'customer' ? 'border-customer-order bg-customer-order/10' : o.released ? `bg-neutral-500/45 ${o.priority ? "border-destructive" : "border-amber-warn"}` : "bg-neutral-700/55 border-neutral-300/70"}`}>
              {o.source === 'customer' && <div className="text-[10px] font-bold text-customer-order mb-1">🟣 OBJEDNÁVKA ZÁKAZNÍK</div>}
              <div className="flex items-start justify-between gap-2">
                <div className={`font-bold flex-1 min-w-0 ${o.released ? (o.priority ? "text-destructive" : "text-amber-warn") : "text-neutral-100"}`}>▸ {o.pickup_address}</div>
                {o.priority && (
                  <span className="text-[10px] px-1.5 py-0.5 border border-destructive text-destructive font-bold blink shrink-0">🚨 URGENT</span>
                )}
              </div>
              {o.destination && <div className={`font-bold ${o.released ? (o.priority ? "text-destructive" : "text-amber-warn") : "text-neutral-100"}`}>→ {o.destination}</div>}
              <div className={`text-xs mt-1 font-medium ${o.released ? "text-foreground/90" : "text-neutral-200"}`}>
                {o.scheduled_time ? `⏱ ${new Date(o.scheduled_time).toLocaleString("cs-CZ", { dateStyle: "short", timeStyle: "short" })}` : "⏱ HNED"}
                {" · "}👥 {o.passengers}
                <VehicleBadge type={o.vehicle_type} />
              </div>
              {o.estimated_price != null && (
                <div className="text-sm font-bold text-purple-200 mt-1">
                  💰 CENA: {Math.round(Number(o.estimated_price))} Kč
                  {o.estimated_distance_km != null ? ` · ${Number(o.estimated_distance_km).toFixed(1)} km` : ""}
                </div>
              )}
              {o.notes && <div className="text-xs text-amber-warn mt-1">⚠ {o.notes}</div>}
              <div className="text-[10px] text-muted-foreground mt-0.5">
                🕒 VYTVOŘENO: {new Date(o.created_at).toLocaleString("cs-CZ", { dateStyle: "short", timeStyle: "short" })}
              </div>

              {o.released ? (
                <Button variant="outline" onClick={() => acceptPending(o.id)} disabled={!online || updatingOrder !== null}
                  className="mt-2 w-full border-2 border-amber-warn bg-amber-warn/15 text-amber-warn font-bold py-2 text-sm">
                  {updatingOrder === o.id ? "PŘIJÍMÁM…" : !online ? "PRO PŘIJETÍ SE PŘEPNĚTE ONLINE" : "▸ VZÍT"}
                </Button>
              ) : (
                <div className="mt-2 w-full border-2 border-neutral-300/60 bg-neutral-200/10 text-neutral-100 font-bold py-2 text-xs text-center">
                  🔒 ČEKÁ NA UVOLNĚNÍ DISPEČEREM
                </div>
              )}
              {isHelper && (
                <div className="mt-2 space-y-2 border-t border-primary/30 pt-2">
                  {!o.released && (
                    <Button type="button" variant="outline" className="w-full font-bold" disabled={helperBusy !== null}
                      onClick={() => helperRelease(o.id)}>🔓 UVOLNIT PRO ŘIDIČE</Button>
                  )}
                  <div className="flex gap-2">
                    <select aria-label="Vybrat řidiče" value={helperPick[o.id] ?? ""}
                      onChange={(e) => setHelperPick(p => ({ ...p, [o.id]: e.target.value }))}
                      className="flex-1 min-w-0 bg-background border border-primary text-foreground text-sm px-2 py-2">
                      <option value="">— vybrat řidiče —</option>
                      {helperDrivers.map(d => <option key={d.id} value={d.id}>{d.call_sign} · {d.full_name}</option>)}
                    </select>
                    <Button type="button" className="font-bold shrink-0" disabled={helperBusy !== null || !helperPick[o.id]}
                      onClick={() => helperAssign(o.id)}>PŘIDĚLIT</Button>
                  </div>
                </div>
              )}

            </div>

          ))}
          {!pending.length && <div className="text-xs text-muted-foreground text-center p-4">Žádné volné zakázky.</div>}
        </section>
      </div>

      {completing && (
        <CompleteRideModal
          order={completing}
          onClose={() => setCompleting(null)}
          onSubmit={submitCompletion}
        />
      )}

      {showRides && user && (
        <RidesModal rides={rides} payouts={payouts} totals={totals} userId={user.id} currentPlate={vehicles.find((v) => v.id === vehicleId)?.plate ?? null} onAdded={loadRides} onPayoutsChanged={loadPayouts} onClose={() => setShowRides(false)} />
      )}
      {showTranslate && <TranslatePanel onClose={() => setShowTranslate(false)} />}

      {user && <WalkieTalkie userId={user.id} callSign={callSign} open={walkieOpen} onClose={() => setWalkieOpen(false)} />}
      {user && (
        <ChatPanel
          open={chatOpen}
          onClose={() => setChatOpen(false)}
          currentUserId={user.id}
          currentUserName={callSign}
          viewerRole="driver"
          unread={chatNotif.unread}
          onActiveThreadChange={setActiveChatThread}
          markRead={chatNotif.markRead}
        />
      )}
    </div>
  );
}

function CompleteRideModal({ order, onClose, onSubmit }: {
  order: Order;
  onClose: () => void;
  onSubmit: (amount: number, method: "cash" | "card" | "invoice") => Promise<void>;
}) {
  const [amount, setAmount] = useState("");
  const [method, setMethod] = useState<"cash" | "card" | "invoice">("cash");
  const [submitting, setSubmitting] = useState(false);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const n = parseFloat(amount.replace(",", "."));
    if (!isFinite(n) || n < 0) { toast.error("Zadej platnou částku"); return; }
    setSubmitting(true);
    try { await onSubmit(n, method); } finally { setSubmitting(false); }
  };

  return (
    <div className="fixed inset-0 bg-black/90 z-[2000] flex items-center justify-center p-4">
      <form onSubmit={submit} className="bg-black border border-primary glow p-5 max-w-sm w-full space-y-4">
        <div className="flex justify-between items-center">
          <h3 className="text-primary font-display text-lg">▸ DOKONČIT JÍZDU</h3>
          <button type="button" onClick={onClose} className="text-muted-foreground hover:text-primary"><X className="w-5 h-5" /></button>
        </div>
        <div className="text-xs text-muted-foreground border-l-2 border-primary/40 pl-2">
          <div className="text-primary font-bold">▸ {order.pickup_address}</div>
          {order.destination && <div>→ {order.destination}</div>}
        </div>
        <div>
          <div className="text-[10px] text-muted-foreground mb-1">ČÁSTKA (Kč)</div>
          <input
            type="number" inputMode="decimal" step="1" min="0" autoFocus
            value={amount} onChange={(e) => setAmount(e.target.value)} required
            className="w-full bg-input border border-primary/40 px-3 py-3 text-primary text-2xl font-display focus:border-primary focus:outline-none"
            placeholder="0"
          />
        </div>
        <div>
          <div className="text-[10px] text-muted-foreground mb-1">ZPŮSOB PLATBY</div>
          <div className="grid grid-cols-3 gap-2">
            <button type="button" onClick={() => setMethod("cash")}
              className={`border py-3 text-xs flex items-center justify-center gap-1 ${
                method === "cash" ? "border-primary bg-primary text-primary-foreground glow" : "border-primary/40 text-primary"
              }`}>
              <Banknote className="w-4 h-4" /> HOTOVĚ
            </button>
            <button type="button" onClick={() => setMethod("card")}
              className={`border py-3 text-xs flex items-center justify-center gap-1 ${
                method === "card" ? "border-primary bg-primary text-primary-foreground glow" : "border-primary/40 text-primary"
              }`}>
              <CreditCard className="w-4 h-4" /> KARTOU
            </button>
            <button type="button" onClick={() => setMethod("invoice")}
              className={`border py-3 text-xs flex items-center justify-center gap-1 ${
                method === "invoice" ? "border-primary bg-primary text-primary-foreground glow" : "border-primary/40 text-primary"
              }`}>
              <FileText className="w-4 h-4" /> FAKT/QR
            </button>
          </div>
        </div>
        <button disabled={submitting} className="w-full border border-primary text-primary py-2.5 hover:bg-primary hover:text-primary-foreground disabled:opacity-50">
          {submitting ? "▸ UKLÁDÁM..." : "▸ POTVRDIT A DOKONČIT"}
        </button>
      </form>
    </div>
  );
}


function RidesModal({ rides, payouts, totals, userId, currentPlate, onAdded, onPayoutsChanged, onClose }: {
  rides: Ride[];
  payouts: Payout[];
  totals: { cash: number; card: number; invoice: number; total: number; count: number; payoutsTotal: number };
  userId: string;
  currentPlate: string | null;
  onAdded: () => void | Promise<void>;
  onPayoutsChanged: () => void | Promise<void>;
  onClose: () => void;
}) {
  const [showAdd, setShowAdd] = useState(false);
  const [amount, setAmount] = useState("");
  const [method, setMethod] = useState<"cash" | "card" | "invoice">("cash");
  const [pickup, setPickup] = useState("");
  const [destination, setDestination] = useState("");
  const [saving, setSaving] = useState(false);
  const [showPayout, setShowPayout] = useState(false);
  const [payoutAmount, setPayoutAmount] = useState("");
  const [payoutReason, setPayoutReason] = useState("");
  const [savingPayout, setSavingPayout] = useState(false);
  const [editRide, setEditRide] = useState<Ride | null>(null);


  const addPayout = async (e: FormEvent) => {
    e.preventDefault();
    const amt = parseFloat(payoutAmount.replace(",", "."));
    if (!isFinite(amt) || amt <= 0) { toast.error("Zadej částku"); return; }
    setSavingPayout(true);
    const { error } = await supabase.from("cash_payouts").insert({
      driver_id: userId,
      created_by: userId,
      amount: amt,
      reason: payoutReason || "",
    });
    setSavingPayout(false);
    if (error) { toast.error(error.message); return; }
    toast.success("▸ VÝDEJ HOTOVOSTI PŘIDÁN");
    setPayoutAmount(""); setPayoutReason(""); setShowPayout(false);
    await onPayoutsChanged();
  };

  const deletePayout = async (id: string) => {
    if (!confirm("Smazat tento výdej?")) return;
    const { error } = await supabase.from("cash_payouts").delete().eq("id", id);
    if (error) { toast.error(error.message); return; }
    toast.success("▸ VÝDEJ SMAZÁN");
    await onPayoutsChanged();
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const amt = parseFloat(amount.replace(",", "."));
    if (!isFinite(amt) || amt <= 0) { toast.error("Zadej částku"); return; }
    setSaving(true);
    const { error } = await supabase.from("rides").insert({
      driver_id: userId,
      order_id: null,
      amount: amt,
      payment_method: method,
      pickup_address: pickup || null,
      destination: destination || null,
      plate: currentPlate ?? null,
    });
    setSaving(false);
    if (error) { toast.error(error.message); return; }
    toast.success("▸ JÍZDA PŘIDÁNA");
    setAmount(""); setPickup(""); setDestination(""); setShowAdd(false);
    await onAdded();
  };

  return (
    <div className="fixed inset-0 bg-black z-[1800] flex flex-col">
      <div className="border-b border-primary/40 p-3 flex items-center justify-between gap-2">
        <h2 className="font-display text-primary glow-text">▸ MOJE JÍZDY ({totals.count})</h2>
        <div className="flex gap-2">
          <button onClick={() => setShowAdd((v) => !v)}
            className="border border-primary px-3 py-1 text-xs hover:bg-primary hover:text-primary-foreground flex items-center gap-1">
            {showAdd ? <X className="w-3 h-3" /> : <Wallet className="w-3 h-3" />}
            {showAdd ? "ZRUŠIT" : "PŘIDAT JÍZDU"}
          </button>
          <button onClick={onClose} className="border border-primary px-3 py-1 text-xs hover:bg-primary hover:text-primary-foreground flex items-center gap-1">
            <X className="w-3 h-3" /> ZAVŘÍT
          </button>
        </div>
      </div>

      {showAdd && (
        <form onSubmit={submit} className="border-b border-primary/40 p-3 space-y-2 bg-primary/5">
          <div className="grid grid-cols-2 gap-2">
            <div>
              <div className="text-[10px] text-muted-foreground mb-1">ČÁSTKA (Kč) *</div>
              <input type="number" inputMode="decimal" step="1" min="1" value={amount}
                onChange={(e) => setAmount(e.target.value)} required
                className="w-full bg-input border border-primary/40 px-2 py-1.5 text-primary text-sm" />
            </div>
            <div>
              <div className="text-[10px] text-muted-foreground mb-1">ZPŮSOB ÚHRADY</div>
              <div className="grid grid-cols-3 gap-1">
                <button type="button" onClick={() => setMethod("cash")}
                  className={`border py-1.5 text-[10px] flex items-center justify-center gap-1 ${
                    method === "cash" ? "border-primary bg-primary text-primary-foreground glow" : "border-primary/40 text-primary"
                  }`}>
                  <Banknote className="w-3 h-3" /> HOT
                </button>
                <button type="button" onClick={() => setMethod("card")}
                  className={`border py-1.5 text-[10px] flex items-center justify-center gap-1 ${
                    method === "card" ? "border-primary bg-primary text-primary-foreground glow" : "border-primary/40 text-primary"
                  }`}>
                  <CreditCard className="w-3 h-3" /> KAR
                </button>
                <button type="button" onClick={() => setMethod("invoice")}
                  className={`border py-1.5 text-[10px] flex items-center justify-center gap-1 ${
                    method === "invoice" ? "border-primary bg-primary text-primary-foreground glow" : "border-primary/40 text-primary"
                  }`}>
                  <FileText className="w-3 h-3" /> FAK
                </button>
              </div>
            </div>
          </div>
          <input placeholder="Odkud (volitelné)" value={pickup} onChange={(e) => setPickup(e.target.value)}
            className="w-full bg-input border border-primary/40 px-2 py-1.5 text-primary text-sm" />
          <input placeholder="Kam (volitelné)" value={destination} onChange={(e) => setDestination(e.target.value)}
            className="w-full bg-input border border-primary/40 px-2 py-1.5 text-primary text-sm" />
          <button disabled={saving} className="w-full border border-primary text-primary py-2 text-sm hover:bg-primary hover:text-primary-foreground disabled:opacity-50">
            {saving ? "▸ UKLÁDÁM..." : "▸ ULOŽIT JÍZDU"}
          </button>
        </form>
      )}

      <div className="p-3 grid grid-cols-2 gap-2 border-b border-primary/40">
        <div className="border border-primary/60 p-2">
          <div className="text-[10px] text-muted-foreground">HOTOVĚ</div>
          <div className="text-base text-primary font-display">{totals.cash.toFixed(0)} Kč</div>
        </div>
        <div className="border border-primary/60 p-2">
          <div className="text-[10px] text-muted-foreground">KARTOU</div>
          <div className="text-base text-primary font-display">{totals.card.toFixed(0)} Kč</div>
        </div>
        <div className="border border-primary/60 p-2">
          <div className="text-[10px] text-muted-foreground">FAKTURA/QR</div>
          <div className="text-base text-primary font-display">{totals.invoice.toFixed(0)} Kč</div>
        </div>
        <div className="border border-primary p-2 glow">
          <div className="text-[10px] text-muted-foreground">CELKEM</div>
          <div className="text-base text-primary font-display">{totals.total.toFixed(0)} Kč</div>
        </div>
      </div>

      <div className="border-b border-primary/40">
        <button
          onClick={() => setShowPayout((v) => !v)}
          className="w-full px-3 py-2 text-left text-xs font-display text-amber-warn hover:bg-amber-warn/10 flex items-center justify-between"
        >
          <span className="flex items-center gap-2">
            <Minus className="w-3 h-3" /> VÝDEJ HOTOVOSTI · {totals.payoutsTotal.toFixed(0)} Kč ({payouts.length})
          </span>
          <span>{showPayout ? "▾" : "▸"}</span>
        </button>
        {showPayout && (
          <div className="p-3 space-y-2 bg-amber-warn/5">
            <form onSubmit={addPayout} className="space-y-2">
              <div className="grid grid-cols-2 gap-2">
                <input
                  type="number" inputMode="decimal" step="1" min="1" placeholder="Částka *"
                  value={payoutAmount} onChange={(e) => setPayoutAmount(e.target.value)} required
                  className="bg-input border border-amber-warn/40 px-2 py-1.5 text-amber-warn text-sm"
                />
                <input
                  placeholder="Důvod" value={payoutReason} onChange={(e) => setPayoutReason(e.target.value)}
                  className="bg-input border border-amber-warn/40 px-2 py-1.5 text-amber-warn text-sm"
                />
              </div>
              <button disabled={savingPayout} className="w-full border border-amber-warn text-amber-warn py-1.5 text-xs hover:bg-amber-warn hover:text-black disabled:opacity-50">
                {savingPayout ? "▸ UKLÁDÁM..." : "▸ PŘIDAT VÝDEJ"}
              </button>
            </form>
            {payouts.length === 0 ? (
              <div className="text-[10px] text-muted-foreground text-center py-2">Žádné výdeje.</div>
            ) : (
              <div className="space-y-1">
                {payouts.map((p) => (
                  <div key={p.id} className="flex justify-between items-center gap-2 border border-amber-warn/30 p-2 text-xs">
                    <div className="min-w-0 flex-1">
                      <div className="text-amber-warn font-bold">−{Number(p.amount).toFixed(0)} Kč</div>
                      {p.reason && <div className="text-[10px] text-muted-foreground truncate">{p.reason}</div>}
                      <div className="text-[10px] text-muted-foreground">
                        {new Date(p.created_at).toLocaleString("cs-CZ", { dateStyle: "short", timeStyle: "short" })}
                      </div>
                    </div>
                    <button onClick={() => deletePayout(p.id)} className="border border-destructive text-destructive px-2 py-1 hover:bg-destructive hover:text-destructive-foreground">
                      <Trash2 className="w-3 h-3" />
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </div>

      <div className="flex-1 overflow-y-auto">
        {rides.length === 0 && <div className="p-6 text-center text-muted-foreground text-xs">Žádné jízdy.</div>}
        {rides.map((r) => (
          <button
            key={r.id}
            onClick={() => setEditRide(r)}
            className="w-full text-left border-b border-primary/20 p-3 text-sm flex justify-between items-start gap-2 hover:bg-primary/5"
          >
            <div className="min-w-0 flex-1">
              <div className="text-primary truncate">▸ {r.pickup_address ?? "—"}</div>
              {r.destination && <div className="text-xs text-muted-foreground truncate">→ {r.destination}</div>}
              <div className="text-[10px] text-muted-foreground">
                {new Date(r.completed_at).toLocaleString("cs-CZ", { dateStyle: "short", timeStyle: "short" })}
              </div>
              <div className="text-[10px] text-primary/60">Klikni pro úpravu ceny</div>
            </div>
            <div className="text-right shrink-0">
              <div className="text-primary font-display">{Number(r.amount).toFixed(0)} Kč</div>
              <div className={`text-[10px] ${r.payment_method === "cash" ? "text-amber-warn" : "text-primary"}`}>
                {PM_LABEL(r.payment_method)}
              </div>
            </div>
          </button>
        ))}
      </div>
      {editRide && (
        <RideEditModal
          ride={editRide}
          onClose={() => setEditRide(null)}
          onSaved={async () => { setEditRide(null); await onAdded(); }}
        />
      )}
    </div>
  );
}

function RideEditModal({ ride, onClose, onSaved }: {
  ride: Ride;
  onClose: () => void;
  onSaved: () => void | Promise<void>;
}) {
  const [amount, setAmount] = useState(String(ride.amount));
  const [method, setMethod] = useState<"cash" | "card" | "invoice">(ride.payment_method);
  const [pickup, setPickup] = useState(ride.pickup_address ?? "");
  const [destination, setDestination] = useState(ride.destination ?? "");
  const [saving, setSaving] = useState(false);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const amt = parseFloat(amount.replace(",", "."));
    if (!isFinite(amt) || amt < 0) { toast.error("Zadej platnou částku"); return; }
    setSaving(true);
    const { error } = await supabase.from("rides").update({
      amount: amt,
      payment_method: method,
      pickup_address: pickup || null,
      destination: destination || null,
    }).eq("id", ride.id);
    setSaving(false);
    if (error) { toast.error(error.message); return; }
    toast.success("▸ JÍZDA UPRAVENA");
    await onSaved();
  };

  const remove = async () => {
    if (!confirm("Smazat tuto jízdu?")) return;
    setSaving(true);
    const { error } = await supabase.from("rides").delete().eq("id", ride.id);
    setSaving(false);
    if (error) { toast.error(error.message); return; }
    toast.success("▸ JÍZDA SMAZÁNA");
    await onSaved();
  };

  return (
    <div className="fixed inset-0 bg-black/90 z-[2000] flex items-center justify-center p-4">
      <form onSubmit={submit} className="bg-black border border-primary glow p-5 max-w-sm w-full space-y-3">
        <div className="flex justify-between items-center">
          <h3 className="text-primary font-display text-lg">▸ UPRAVIT JÍZDU</h3>
          <button type="button" onClick={onClose} className="text-muted-foreground hover:text-primary"><X className="w-5 h-5" /></button>
        </div>
        <div className="text-[10px] text-muted-foreground">
          {new Date(ride.completed_at).toLocaleString("cs-CZ", { dateStyle: "short", timeStyle: "short" })}
        </div>
        <div>
          <div className="text-[10px] text-muted-foreground mb-1">ČÁSTKA (Kč) *</div>
          <input
            type="number" inputMode="decimal" step="1" min="0" autoFocus
            value={amount} onChange={(e) => setAmount(e.target.value)} required
            className="w-full bg-input border border-primary/40 px-3 py-3 text-primary text-2xl font-display focus:border-primary focus:outline-none"
          />
        </div>
        <div>
          <div className="text-[10px] text-muted-foreground mb-1">ZPŮSOB PLATBY</div>
          <div className="grid grid-cols-3 gap-2">
            <button type="button" onClick={() => setMethod("cash")}
              className={`border py-2 text-xs flex items-center justify-center gap-1 ${
                method === "cash" ? "border-primary bg-primary text-primary-foreground glow" : "border-primary/40 text-primary"
              }`}>
              <Banknote className="w-4 h-4" /> HOTOVĚ
            </button>
            <button type="button" onClick={() => setMethod("card")}
              className={`border py-2 text-xs flex items-center justify-center gap-1 ${
                method === "card" ? "border-primary bg-primary text-primary-foreground glow" : "border-primary/40 text-primary"
              }`}>
              <CreditCard className="w-4 h-4" /> KARTOU
            </button>
            <button type="button" onClick={() => setMethod("invoice")}
              className={`border py-2 text-xs flex items-center justify-center gap-1 ${
                method === "invoice" ? "border-primary bg-primary text-primary-foreground glow" : "border-primary/40 text-primary"
              }`}>
              <FileText className="w-4 h-4" /> FAKT/QR
            </button>
          </div>
        </div>
        <input placeholder="Odkud" value={pickup} onChange={(e) => setPickup(e.target.value)}
          className="w-full bg-input border border-primary/40 px-2 py-1.5 text-primary text-sm" />
        <input placeholder="Kam" value={destination} onChange={(e) => setDestination(e.target.value)}
          className="w-full bg-input border border-primary/40 px-2 py-1.5 text-primary text-sm" />
        <div className="flex gap-2 pt-1">
          <button type="button" onClick={remove} disabled={saving} className="border border-destructive text-destructive px-3 py-2 text-xs hover:bg-destructive hover:text-white flex items-center gap-1 disabled:opacity-50">
            <Trash2 className="w-4 h-4" /> SMAZAT
          </button>
          <button disabled={saving} className="flex-1 border border-primary text-primary py-2 hover:bg-primary hover:text-primary-foreground disabled:opacity-50">
            {saving ? "▸ UKLÁDÁM..." : "▸ ULOŽIT"}
          </button>
        </div>
      </form>
    </div>
  );
}

