(function(root){
function departure(start, gap, days, strategy, rest = 60) {
  const base = start + 480 + rest;
  const raw = base + Math.ceil(gap / (strategy === "today" ? 1 : Math.max(1, days)));
  const end = Math.min(1320, Math.max(900, start, raw));
  return { end, raw, adjustment: end - base, remaining: gap - (end - base) };
}
  const api = { departure };
  if (typeof module !== "undefined" && module.exports) module.exports=api;
  else root.FreeeTimeMath=api;
})(globalThis);
