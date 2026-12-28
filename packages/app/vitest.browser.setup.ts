// A CI runner has no pointing device, and its Chromium reports a coarse pointer whatever the launch
// flags say. Browser tests run as on a desktop with a mouse: hover cards open on hover and
// hover-revealed controls wait for hover. Everything else reads the real media queries.
const DESKTOP_POINTER: Record<string, boolean> = {
  "(hover: hover) and (pointer: fine)": true,
  "(any-pointer: coarse)": false,
  "(pointer: coarse)": false,
};

const realMatchMedia = window.matchMedia.bind(window);

window.matchMedia = (query: string): MediaQueryList => {
  const list = realMatchMedia(query);
  if (!(query in DESKTOP_POINTER)) return list;
  return new Proxy(list, {
    get(target, property) {
      if (property === "matches") return DESKTOP_POINTER[query];
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
};
