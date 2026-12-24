// Icons exported read-only from Francis's Core UI 17.3 Pro Figma kit (Icons page), recoloured to currentColor.
// Markup is read from the static SVG files at module scope. It is not a function argument.
import type { SVGProps } from "react";

const raw = import.meta.glob("./*.svg", {
  query: "?raw",
  import: "default",
  eager: true,
}) as Record<string, string>;

const prepared: Record<string, { inner: string; vb: string }> = {};
for (const [path, src] of Object.entries(raw)) {
  prepared[path] = {
    inner: src.replace(/^[\s\S]*?<svg[^>]*>/, "").replace(/<\/svg>\s*$/, ""),
    vb: /viewBox="([^"]+)"/.exec(src)?.[1] ?? "0 0 24 24",
  };
}

type IconProps = SVGProps<SVGSVGElement>;

const chatting = prepared["./chatting-01.svg"];
const store = prepared["./store-01.svg"];
const truck = prepared["./delivery-truck-01.svg"];
const wallet = prepared["./wallet-01.svg"];
const moneySafe = prepared["./money-security.svg"];
const msgLock = prepared["./message-lock-01.svg"];
const aiChat = prepared["./ai-chat-01.svg"];
const lang = prepared["./language-circle.svg"];
const check = prepared["./checkmark-circle-02.svg"];
const clock = prepared["./clock-01.svg"];
const storeLoc = prepared["./store-location-01.svg"];
const payout = prepared["./money-receive-01.svg"];
const basket = prepared["./shopping-basket-01.svg"];
const wrench = prepared["./wrench-01.svg"];
const sms = prepared["./message-01.svg"];
const rcs = prepared["./bubble-chat.svg"];
const call = prepared["./call.svg"];
const muse = prepared["./muse-official.svg"];
const whatsapp = prepared["./whatsapp-si.svg"];
const tap = prepared["./tap-01.svg"];
const bulb = prepared["./bulb.svg"];
const clean = prepared["./cleaning-bucket.svg"];
const lock = prepared["./lock.svg"];
const incognito = prepared["./incognito.svg"];
const calendar = prepared["./calendar-01.svg"];
const camera = prepared["./camera-01.svg"];
const upload = prepared["./upload-01.svg"];
const star = prepared["./star.svg"];
const team = prepared["./user-group.svg"];
const analytics = prepared["./analytics-01.svg"];
const delivered = prepared["./package-delivered.svg"];
const password = prepared["./security-password.svg"];
const pin = prepared["./map-pin.svg"];
const userShield = prepared["./user-shield-01.svg"];
const phone = prepared["./smart-phone-01.svg"];
const sparkles = prepared["./sparkles.svg"];

export const IChat = (p: IconProps) => (
  <svg
    viewBox={chatting.vb}
    fill="none"
    aria-hidden="true"
    {...p}
    dangerouslySetInnerHTML={{ __html: chatting.inner }}
  />
);
IChat.displayName = "chatting-01";
export const IStore = (p: IconProps) => (
  <svg
    viewBox={store.vb}
    fill="none"
    aria-hidden="true"
    {...p}
    dangerouslySetInnerHTML={{ __html: store.inner }}
  />
);
IStore.displayName = "store-01";
export const ITruck = (p: IconProps) => (
  <svg
    viewBox={truck.vb}
    fill="none"
    aria-hidden="true"
    {...p}
    dangerouslySetInnerHTML={{ __html: truck.inner }}
  />
);
ITruck.displayName = "delivery-truck-01";
export const IWallet = (p: IconProps) => (
  <svg
    viewBox={wallet.vb}
    fill="none"
    aria-hidden="true"
    {...p}
    dangerouslySetInnerHTML={{ __html: wallet.inner }}
  />
);
IWallet.displayName = "wallet-01";
export const IMoneySafe = (p: IconProps) => (
  <svg
    viewBox={moneySafe.vb}
    fill="none"
    aria-hidden="true"
    {...p}
    dangerouslySetInnerHTML={{ __html: moneySafe.inner }}
  />
);
IMoneySafe.displayName = "money-security";
export const IMsgLock = (p: IconProps) => (
  <svg
    viewBox={msgLock.vb}
    fill="none"
    aria-hidden="true"
    {...p}
    dangerouslySetInnerHTML={{ __html: msgLock.inner }}
  />
);
IMsgLock.displayName = "message-lock-01";
export const IAiChat = (p: IconProps) => (
  <svg
    viewBox={aiChat.vb}
    fill="none"
    aria-hidden="true"
    {...p}
    dangerouslySetInnerHTML={{ __html: aiChat.inner }}
  />
);
IAiChat.displayName = "ai-chat-01";
export const ILang = (p: IconProps) => (
  <svg
    viewBox={lang.vb}
    fill="none"
    aria-hidden="true"
    {...p}
    dangerouslySetInnerHTML={{ __html: lang.inner }}
  />
);
ILang.displayName = "language-circle";
export const ICheck = (p: IconProps) => (
  <svg
    viewBox={check.vb}
    fill="none"
    aria-hidden="true"
    {...p}
    dangerouslySetInnerHTML={{ __html: check.inner }}
  />
);
ICheck.displayName = "checkmark-circle-02";
export const IClock = (p: IconProps) => (
  <svg
    viewBox={clock.vb}
    fill="none"
    aria-hidden="true"
    {...p}
    dangerouslySetInnerHTML={{ __html: clock.inner }}
  />
);
IClock.displayName = "clock-01";
export const IStoreLoc = (p: IconProps) => (
  <svg
    viewBox={storeLoc.vb}
    fill="none"
    aria-hidden="true"
    {...p}
    dangerouslySetInnerHTML={{ __html: storeLoc.inner }}
  />
);
IStoreLoc.displayName = "store-location-01";
export const IPayout = (p: IconProps) => (
  <svg
    viewBox={payout.vb}
    fill="none"
    aria-hidden="true"
    {...p}
    dangerouslySetInnerHTML={{ __html: payout.inner }}
  />
);
IPayout.displayName = "money-receive-01";
export const IBasket = (p: IconProps) => (
  <svg
    viewBox={basket.vb}
    fill="none"
    aria-hidden="true"
    {...p}
    dangerouslySetInnerHTML={{ __html: basket.inner }}
  />
);
IBasket.displayName = "shopping-basket-01";
export const IWrench = (p: IconProps) => (
  <svg
    viewBox={wrench.vb}
    fill="none"
    aria-hidden="true"
    {...p}
    dangerouslySetInnerHTML={{ __html: wrench.inner }}
  />
);
IWrench.displayName = "wrench-01";
// v2: channel marks + trade/safety marks (Core UI), WhatsApp glyph from Simple Icons (CC0-1.0), monochrome.
export const ISms = (p: IconProps) => (
  <svg
    viewBox={sms.vb}
    fill="none"
    aria-hidden="true"
    {...p}
    dangerouslySetInnerHTML={{ __html: sms.inner }}
  />
);
ISms.displayName = "message-01";
export const IRcs = (p: IconProps) => (
  <svg
    viewBox={rcs.vb}
    fill="none"
    aria-hidden="true"
    {...p}
    dangerouslySetInnerHTML={{ __html: rcs.inner }}
  />
);
IRcs.displayName = "bubble-chat";
export const ICall = (p: IconProps) => (
  <svg
    viewBox={call.vb}
    fill="none"
    aria-hidden="true"
    {...p}
    dangerouslySetInnerHTML={{ __html: call.inner }}
  />
);
ICall.displayName = "call";
export const IMuse = (p: IconProps) => (
  <svg
    viewBox={muse.vb}
    fill="none"
    aria-hidden="true"
    {...p}
    dangerouslySetInnerHTML={{ __html: muse.inner }}
  />
);
IMuse.displayName = "muse-official";
export const IWhatsApp = (p: IconProps) => (
  <svg
    viewBox={whatsapp.vb}
    fill="none"
    aria-hidden="true"
    {...p}
    dangerouslySetInnerHTML={{ __html: whatsapp.inner }}
  />
);
IWhatsApp.displayName = "whatsapp-si";
export const ITap = (p: IconProps) => (
  <svg
    viewBox={tap.vb}
    fill="none"
    aria-hidden="true"
    {...p}
    dangerouslySetInnerHTML={{ __html: tap.inner }}
  />
);
ITap.displayName = "tap-01";
export const IBulb = (p: IconProps) => (
  <svg
    viewBox={bulb.vb}
    fill="none"
    aria-hidden="true"
    {...p}
    dangerouslySetInnerHTML={{ __html: bulb.inner }}
  />
);
IBulb.displayName = "bulb";
export const IClean = (p: IconProps) => (
  <svg
    viewBox={clean.vb}
    fill="none"
    aria-hidden="true"
    {...p}
    dangerouslySetInnerHTML={{ __html: clean.inner }}
  />
);
IClean.displayName = "cleaning-bucket";
export const ILock = (p: IconProps) => (
  <svg
    viewBox={lock.vb}
    fill="none"
    aria-hidden="true"
    {...p}
    dangerouslySetInnerHTML={{ __html: lock.inner }}
  />
);
ILock.displayName = "lock";
export const IIncognito = (p: IconProps) => (
  <svg
    viewBox={incognito.vb}
    fill="none"
    aria-hidden="true"
    {...p}
    dangerouslySetInnerHTML={{ __html: incognito.inner }}
  />
);
IIncognito.displayName = "incognito";
export const ICalendar = (p: IconProps) => (
  <svg
    viewBox={calendar.vb}
    fill="none"
    aria-hidden="true"
    {...p}
    dangerouslySetInnerHTML={{ __html: calendar.inner }}
  />
);
ICalendar.displayName = "calendar-01";
export const ICamera = (p: IconProps) => (
  <svg
    viewBox={camera.vb}
    fill="none"
    aria-hidden="true"
    {...p}
    dangerouslySetInnerHTML={{ __html: camera.inner }}
  />
);
ICamera.displayName = "camera-01";
export const IUpload = (p: IconProps) => (
  <svg
    viewBox={upload.vb}
    fill="none"
    aria-hidden="true"
    {...p}
    dangerouslySetInnerHTML={{ __html: upload.inner }}
  />
);
IUpload.displayName = "upload-01";
export const IStar = (p: IconProps) => (
  <svg
    viewBox={star.vb}
    fill="none"
    aria-hidden="true"
    {...p}
    dangerouslySetInnerHTML={{ __html: star.inner }}
  />
);
IStar.displayName = "star";
export const ITeam = (p: IconProps) => (
  <svg
    viewBox={team.vb}
    fill="none"
    aria-hidden="true"
    {...p}
    dangerouslySetInnerHTML={{ __html: team.inner }}
  />
);
ITeam.displayName = "user-group";
export const IAnalytics = (p: IconProps) => (
  <svg
    viewBox={analytics.vb}
    fill="none"
    aria-hidden="true"
    {...p}
    dangerouslySetInnerHTML={{ __html: analytics.inner }}
  />
);
IAnalytics.displayName = "analytics-01";
export const IDelivered = (p: IconProps) => (
  <svg
    viewBox={delivered.vb}
    fill="none"
    aria-hidden="true"
    {...p}
    dangerouslySetInnerHTML={{ __html: delivered.inner }}
  />
);
IDelivered.displayName = "package-delivered";
export const IPassword = (p: IconProps) => (
  <svg
    viewBox={password.vb}
    fill="none"
    aria-hidden="true"
    {...p}
    dangerouslySetInnerHTML={{ __html: password.inner }}
  />
);
IPassword.displayName = "security-password";
export const IPin = (p: IconProps) => (
  <svg
    viewBox={pin.vb}
    fill="none"
    aria-hidden="true"
    {...p}
    dangerouslySetInnerHTML={{ __html: pin.inner }}
  />
);
IPin.displayName = "map-pin";
export const IUserShield = (p: IconProps) => (
  <svg
    viewBox={userShield.vb}
    fill="none"
    aria-hidden="true"
    {...p}
    dangerouslySetInnerHTML={{ __html: userShield.inner }}
  />
);
IUserShield.displayName = "user-shield-01";
export const IPhone = (p: IconProps) => (
  <svg
    viewBox={phone.vb}
    fill="none"
    aria-hidden="true"
    {...p}
    dangerouslySetInnerHTML={{ __html: phone.inner }}
  />
);
IPhone.displayName = "smart-phone-01";
export const ISparkles = (p: IconProps) => (
  <svg
    viewBox={sparkles.vb}
    fill="none"
    aria-hidden="true"
    {...p}
    dangerouslySetInnerHTML={{ __html: sparkles.inner }}
  />
);
ISparkles.displayName = "sparkles";
