export type VisionProfileId =
  | "20/20"
  | "age-40"
  | "age-50"
  | "age-60"
  | "age-70"
  | "blurred"
  | "protanopia"
  | "deuteranopia"
  | "tritanopia"
  | "achromatopsia";

export interface VisionProfile {
  id: VisionProfileId;
  label: string;
  description: string;
  cssFilter?: string;
  colorMatrix?: string;
}

export const VISION_PROFILES: Record<VisionProfileId, VisionProfile> = {
  "20/20": {
    id: "20/20",
    label: "20/20 (Baseline)",
    description: "Sharp, unfiltered rendering.",
  },
  "age-40": {
    id: "age-40",
    label: "Age 40 (~20/30)",
    description: "Early presbyopia: mild focus softening and slight contrast dip.",
    cssFilter: "blur(0.4px) contrast(0.95) saturate(0.96)",
  },
  "age-50": {
    id: "age-50",
    label: "Age 50 (~20/40)",
    description: "Moderate presbyopia: noticeable blur, lower contrast, faint lens warmth.",
    cssFilter: "blur(0.85px) contrast(0.88) sepia(0.06) saturate(0.92)",
  },
  "age-60": {
    id: "age-60",
    label: "Age 60 (~20/60)",
    description: "Reduced acuity & contrast sensitivity with mild yellowing.",
    cssFilter: "blur(1.4px) contrast(0.78) sepia(0.14) brightness(1.03) saturate(0.86)",
  },
  "age-70": {
    id: "age-70",
    label: "Age 70 (~20/80)",
    description: "Low vision: heavy blur, low contrast, pronounced lens yellowing.",
    cssFilter: "blur(2.2px) contrast(0.68) sepia(0.22) brightness(1.06) saturate(0.78)",
  },
  blurred: {
    id: "blurred",
    label: "Blurred (2px)",
    description: "Unfocused blur only, without contrast or color shift.",
    cssFilter: "blur(2.0px)",
  },
  protanopia: {
    id: "protanopia",
    label: "Protanopia",
    description: "Red-blind color vision deficiency.",
    colorMatrix: "0.567 0.433 0 0 0  0.558 0.442 0 0 0  0 0.242 0.758 0 0  0 0 0 1 0",
  },
  deuteranopia: {
    id: "deuteranopia",
    label: "Deuteranopia",
    description: "Green-blind color vision deficiency.",
    colorMatrix: "0.625 0.375 0 0 0  0.7 0.3 0 0 0  0 0.3 0.7 0 0  0 0 0 1 0",
  },
  tritanopia: {
    id: "tritanopia",
    label: "Tritanopia",
    description: "Blue-yellow color vision deficiency.",
    colorMatrix: "0.95 0.05 0 0 0  0 0.433 0.567 0 0  0 0.475 0.525 0 0  0 0 0 1 0",
  },
  achromatopsia: {
    id: "achromatopsia",
    label: "Achromatopsia",
    description: "Complete color blindness (grayscale).",
    cssFilter: "grayscale(1)",
  },
};

export const VISION_ALIASES: Record<string, VisionProfileId> = {
  normal: "20/20",
  default: "20/20",
  "20-20": "20/20",
  "20/30": "age-40",
  "20-30": "age-40",
  "20/40": "age-50",
  "20-40": "age-50",
  "20/60": "age-60",
  "20-60": "age-60",
  "20/80": "age-70",
  "20-80": "age-70",
  "low-vision": "age-70",
};

export function resolveVisionProfile(input?: string): VisionProfile {
  if (!input || !input.trim()) return VISION_PROFILES["20/20"];
  const key = input.trim().toLowerCase();
  const canonical = (key in VISION_PROFILES ? key : VISION_ALIASES[key]) as VisionProfileId | undefined;
  if (!canonical) {
    const valid = Object.keys(VISION_PROFILES).join(", ");
    const aliases = Object.keys(VISION_ALIASES).join(", ");
    throw new Error(`Unknown vision profile "${input}". Valid profiles: ${valid} (aliases: ${aliases}).`);
  }
  return VISION_PROFILES[canonical];
}

export function buildVisionFilterMarkup(profile: VisionProfile): { svgDefs: string; imgFilterCss: string } {
  const filters: string[] = [];
  let svgDefs = "";
  if (profile.colorMatrix) {
    svgDefs = `<svg width="0" height="0" style="position:absolute" aria-hidden="true"><defs><filter id="__stampede_vision_matrix" color-interpolation-filters="sRGB"><feColorMatrix type="matrix" values="${profile.colorMatrix}"/></filter></defs></svg>`;
    filters.push("url(#__stampede_vision_matrix)");
  }
  if (profile.cssFilter) {
    filters.push(profile.cssFilter);
  }
  return { svgDefs, imgFilterCss: filters.join(" ") };
}
