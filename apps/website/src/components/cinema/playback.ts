import { tracking } from "./tracking";

const times = [0, 3.2, 8.4, 13.8, 19.2, 24.6, 30];
const clamp = (x: number) => Math.min(1, Math.max(0, x));
const ease = (x: number) => 1 - (1 - clamp(x)) ** 3;

export function mountFilm(root: HTMLElement, play: string, pause: string) {
  const query = <T extends HTMLElement>(css: string, type: new () => T): T => {
    const el = root.querySelector(css);
    if (!(el instanceof type)) throw new Error("Missing film element " + css);
    return el;
  };
  const stage = query(".d-stage", HTMLElement),
    track = query(".d-track", HTMLElement),
    loop = query(".d-loop", HTMLElement),
    screen = query(".d-screen", HTMLCanvasElement);
  const ctx = screen.getContext("2d");
  if (!ctx) return;
  const vision = tracking(query(".d-vision", HTMLCanvasElement));
  const clips = [
    query("video:first-child", HTMLVideoElement),
    query("video:nth-child(2)", HTMLVideoElement),
  ] as const;
  const shots = Array.from(root.querySelectorAll<HTMLElement>(".d-shot"));
  const buttons = Array.from(root.querySelectorAll<HTMLButtonElement>(".d-rail button"));
  const toggle = query(".d-toggle", HTMLButtonElement),
    hint = query(".d-scroll", HTMLElement),
    example = query(".d-example", HTMLElement);
  const portrait = matchMedia(
    "(max-width:760px) and (orientation:portrait),(max-aspect-ratio:4/5)",
  );
  const reduced = matchMedia("(prefers-reduced-motion:reduce)");
  const poster = new Image();
  const film = document.createElement("video");
  film.muted = film.playsInline = true;
  const events = new AbortController();
  const { signal } = events;
  let frame = 0,
    previous = 0,
    logical = 0,
    shown = 0,
    loaded = false,
    failed = false,
    frozen = false;
  let front: 0 | 1 = 0,
    playing = false,
    denied = false;
  function schedule() {
    if (!frame && !signal.aborted) frame = requestAnimationFrame(render);
  }
  function jump(i: number) {
    const a = times[i] ?? 0,
      b = times[i + 1] ?? 30;
    const h = stage.offsetHeight;
    scrollBy({
      top:
        track.getBoundingClientRect().top -
        parseFloat(getComputedStyle(stage).top) +
        h * (0.12 + (11.88 * (a + b)) / 60),
      behavior: "instant",
    });
  }
  buttons.forEach((button, i) => {
    button.addEventListener(
      "click",
      () => {
        jump(i + 1);
      },
      { signal },
    );
  });
  hint.addEventListener(
    "click",
    () => {
      jump(1);
    },
    { signal },
  );
  toggle.addEventListener(
    "click",
    () => {
      frozen = denied ? false : !frozen;
      denied = false;
      schedule();
    },
    { signal },
  );
  function run(clip: HTMLVideoElement) {
    void clip.play().catch((error: unknown) => {
      if (error instanceof DOMException && error.name === "AbortError") return;
      denied = true;
      schedule();
    });
  }
  function opening(visible: boolean, time: number) {
    const active = visible && !frozen && !reduced.matches && !denied;
    if (active !== playing) {
      playing = active;
      if (playing) {
        for (const clip of clips) if (!clip.src) clip.src = "/cinema/loop.mp4";
        run(clips[front]);
      } else for (const clip of clips) clip.pause();
    }
    if (!visible) return;
    const current = clips[front],
      next = clips[front === 0 ? 1 : 0];
    if (active && current.currentTime >= 4.25) {
      if (next.paused) run(next);
      if (next.readyState >= 2) {
        next.style.zIndex = "1";
        current.style.zIndex = "0";
        next.style.opacity = String(clamp(next.currentTime / 0.6));
        if (next.currentTime >= 0.6) {
          current.pause();
          current.currentTime = 0;
          current.style.opacity = "0";
          front = front === 0 ? 1 : 0;
        }
      }
    }
    if (current.readyState >= 2 || poster.naturalWidth)
      vision(current.readyState >= 2 ? current : poster, time, portrait.matches, !active);
    if (active) schedule();
  }
  function reset() {
    loaded = false;
    failed = false;
    shown = 0;
    film.removeAttribute("src");
    film.load();
    screen.style.opacity = "0";
    schedule();
  }
  function paint() {
    if (!ctx || film.readyState < 2 || film.seeking || !film.videoWidth) return;
    if (screen.width !== film.videoWidth || screen.height !== film.videoHeight) {
      screen.width = film.videoWidth;
      screen.height = film.videoHeight;
    }
    ctx.drawImage(film, 0, 0);
    shown = film.currentTime;
    loaded = true;
    screen.style.opacity = "1";
    schedule();
  }
  function render(now: number) {
    frame = 0;
    const h = stage.offsetHeight,
      rect = track.getBoundingClientRect();
    const progress = (parseFloat(getComputedStyle(stage).top) - rect.top) / h;
    const motionless = reduced.matches;
    const visible = !document.hidden && rect.bottom > 0 && rect.top < innerHeight;
    opening(visible && progress < 0.12, now);
    if (!visible) return;
    const dt = previous ? Math.min(now - previous, 80) : 16.67;
    previous = now;
    const target = 30 * clamp((progress - 0.12) / 11.88);
    logical += (target - logical) * (motionless ? 1 : 1 - 0.86 ** (dt / 16.67));
    if (Math.abs(logical - target) > 0.003) schedule();
    else logical = target;
    if (!film.src && !failed && progress > 0) {
      film.src = portrait.matches ? "/cinema/portrait.mp4" : "/cinema/street.mp4";
      film.load();
    }
    // Keep the last decoded frame on screen until its replacement can be painted.
    const desired = Math.min(718, Math.round(logical * 24)) / 24;
    if (!failed && loaded && !film.seeking && Math.abs(desired - shown) > 0.02)
      film.currentTime = desired;
    const time = failed ? logical : shown;
    const initial = progress < 0.55;
    loop.style.opacity = String(loaded ? 1 - clamp(progress / 0.12) : 1);
    if (!motionless) screen.style.transform = "scale(" + String(1 + 0.025 * ease(time / 2.4)) + ")";
    toggle.hidden = !initial || motionless;
    toggle.textContent = frozen || denied ? play : pause;
    hint.hidden = example.hidden = !initial;
    root.classList.toggle("d-chapters", time > 2.45);
    shots.forEach((shot, i) => {
      const a = times[i] ?? 0,
        b = times[i + 1] ?? 30;
      const u = (time - a) / (b - a);
      const show =
        i === 0
          ? 1 - clamp(progress / 0.55)
          : ease((u - 0.06) / 0.16) * (i === 5 ? 1 : ease((0.95 - u) / 0.12));
      shot.style.setProperty("--rise", String((1 - show) * 110) + "%");
      shot.style.setProperty("--alpha", String(show));
      buttons[i - 1]?.setAttribute("aria-current", String(u >= 0 && u < 1));
    });
    root.style.setProperty(
      "--drift",
      String(motionless ? 0 : Math.min(1.5, Math.max(0, rect.bottom / h - 1)) * h) + "px",
    );
  }
  film.addEventListener("loadeddata", paint, { signal });
  film.addEventListener("seeked", paint, { signal });
  film.addEventListener(
    "error",
    () => {
      failed = true;
      loaded = false;
      schedule();
    },
    { signal },
  );
  portrait.addEventListener("change", reset, { signal });
  reduced.addEventListener("change", schedule, { signal });
  for (const event of ["scroll", "resize", "pageshow"])
    window.addEventListener(event, schedule, { passive: true, signal });
  document.addEventListener(
    "visibilitychange",
    () => {
      if (document.hidden) opening(false, 0);
      else schedule();
    },
    { signal },
  );
  poster.addEventListener("load", schedule, { signal });
  poster.src = "/cinema/opening.jpg";
  root.classList.add("d-ready");
  schedule();
  return () => {
    events.abort();
    cancelAnimationFrame(frame);
    root.classList.remove("d-ready");
    for (const video of [...clips, film]) {
      video.pause();
      video.removeAttribute("src");
      video.load();
    }
  };
}
