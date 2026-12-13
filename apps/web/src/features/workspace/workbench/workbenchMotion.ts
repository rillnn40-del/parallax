export function prefersReducedMotion(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return false;
  }
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

export function startWaapiAnimation(
  el: HTMLElement,
  keyframes: Keyframe[],
  options: KeyframeAnimationOptions,
): Animation | null {
  if (typeof el.animate !== "function") {
    return null;
  }
  const anim = el.animate(keyframes, options);
  // Suppress expected AbortError rejection when an in-flight WAAPI animation is canceled.
  if (anim.finished && typeof anim.finished.catch === "function") {
    void anim.finished.catch(() => {});
  }
  return anim;
}

export function cancelWaapiAnimation(anim: Animation | null): void {
  if (!anim) {
    return;
  }
  if (anim.finished && typeof anim.finished.catch === "function") {
    void anim.finished.catch(() => {});
  }
  anim.cancel();
}
