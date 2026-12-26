export interface ParsedDealPricing {
  regularPrice: number | null;
  salePrice: number | null;
  discountAmount: number | null;
  discountPercent: number | null;
  minQty: number;
  dealScore: number;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function parseDollarValue(raw: string): number | null {
  const num = Number.parseFloat(raw.replace(/,/g, ""));
  if (!Number.isFinite(num) || num < 0 || num > 10000) return null;
  return round2(num);
}

/**
 * Extract structured sale price, regular price, dollar savings, percent off,
 * minimum quantity, and a composite 0-100 deal score from messy grocery offer strings.
 */
export function parseDealPricing(input: {
  offerPrice?: string | null;
  title?: string | null;
  description?: string | null;
  regularPriceHint?: number | null;
  salePriceHint?: number | null;
}): ParsedDealPricing {
  const priceText = (input.offerPrice ?? "").trim();
  const combined = [priceText, input.title ?? "", input.description ?? ""]
    .filter(Boolean)
    .join(" — ");

  let regularPrice: number | null =
    typeof input.regularPriceHint === "number" && Number.isFinite(input.regularPriceHint) && input.regularPriceHint > 0
      ? round2(input.regularPriceHint)
      : null;
  let salePrice: number | null =
    typeof input.salePriceHint === "number" && Number.isFinite(input.salePriceHint) && input.salePriceHint > 0
      ? round2(input.salePriceHint)
      : null;
  let discountAmount: number | null = null;
  let discountPercent: number | null = null;
  let minQty = 1;

  // 1. Regular price hints ("Reg. $5.99", "Regularly $6.49", "Was $4.99")
  if (regularPrice === null) {
    const regMatch = combined.match(/\b(?:reg(?:ular(?:ly)?)?\.?|was|orig(?:inal)?\.?)\s*\$(\d+(?:\.\d{1,2})?)/i);
    if (regMatch) {
      regularPrice = parseDollarValue(regMatch[1]);
    }
  }

  // 2. Minimum quantity hints ("when you buy 2", "buy 3")
  const buyQtyMatch = combined.match(/\b(?:when\s+you\s+buy|buy|wyb|on)\s+(\d+)\b(?!\s*(?:%|off|for|\$))/i);
  if (buyQtyMatch) {
    const q = Number.parseInt(buyQtyMatch[1], 10);
    if (q >= 1 && q <= 20) minQty = q;
  }

  // 3. BOGO / Buy X Get Y patterns
  const bogoFreeMatch = combined.match(/\b(?:bogo|buy\s*(\d+|one|two|three)\s*(?:,?\s*)?get\s*(\d+|one|two|three)\s*free)\b/i);
  const bogoPctMatch = combined.match(/\bbuy\s*(\d+|one|two)\s*(?:,?\s*)?get\s*(\d+|one|two)\s*(\d{1,2})%\s*off\b/i);
  const wordToNum = (v?: string): number => {
    if (!v) return 1;
    const low = v.toLowerCase();
    if (low === "one") return 1;
    if (low === "two") return 2;
    if (low === "three") return 3;
    const parsed = Number.parseInt(low, 10);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 1;
  };

  if (bogoPctMatch) {
    const buyN = wordToNum(bogoPctMatch[1]);
    const getN = wordToNum(bogoPctMatch[2]);
    const pct = Number.parseFloat(bogoPctMatch[3]);
    minQty = Math.max(minQty, buyN + getN);
    if (pct > 0 && pct <= 100) {
      discountPercent = round2((getN * pct) / (buyN + getN));
    }
  } else if (bogoFreeMatch) {
    const buyN = bogoFreeMatch[1] ? wordToNum(bogoFreeMatch[1]) : 1;
    const getN = bogoFreeMatch[2] ? wordToNum(bogoFreeMatch[2]) : 1;
    minQty = Math.max(minQty, buyN + getN);
    discountPercent = round2((getN / (buyN + getN)) * 100);
  }

  // 4. Explicit percent off ("25% off", "Save 30%")
  if (discountPercent === null) {
    const pctMatch =
      priceText.match(/(\d{1,2}(?:\.\d+)?)\s*%\s*off/i) ??
      priceText.match(/save\s*(\d{1,2}(?:\.\d+)?)\s*%/i) ??
      combined.match(/(\d{1,2}(?:\.\d+)?)\s*%\s*off/i) ??
      combined.match(/save\s*(\d{1,2}(?:\.\d+)?)\s*%/i);
    if (pctMatch) {
      const pct = Number.parseFloat(pctMatch[1]);
      if (pct > 0 && pct <= 99) discountPercent = round2(pct);
    }
  }

  // 5. Explicit dollar savings ("Save $2.00", "$5 off", "$3.50 off")
  const saveMatch =
    priceText.match(/(?:save\s*\$(\d+(?:\.\d{1,2})?)|\$(\d+(?:\.\d{1,2})?)\s*off)/i) ??
    combined.match(/(?:save\s*\$(\d+(?:\.\d{1,2})?)|\$(\d+(?:\.\d{1,2})?)\s*off)/i);
  if (saveMatch) {
    discountAmount = parseDollarValue(saveMatch[1] ?? saveMatch[2]);
  } else {
    const centSaveMatch =
      priceText.match(/(?:save\s*(\d{1,2})\s*(?:¢|cents?)|(\d{1,2})\s*(?:¢|cents?)\s*off)/i) ??
      combined.match(/(?:save\s*(\d{1,2})\s*(?:¢|cents?)|(\d{1,2})\s*(?:¢|cents?)\s*off)/i);
    if (centSaveMatch) {
      const cents = Number.parseInt(centSaveMatch[1] ?? centSaveMatch[2], 10);
      if (cents > 0 && cents < 100) discountAmount = round2(cents / 100);
    }
  }

  // 6. Multi-buy sale price ("2 for $5", "3/$10", "4 for $12.00")
  if (salePrice === null) {
    const multiMatch =
      priceText.match(/\b(\d+)\s*(?:for|\/)\s*\$(\d+(?:\.\d{1,2})?)\b/i) ??
      combined.match(/\b(\d+)\s*(?:for|\/)\s*\$(\d+(?:\.\d{1,2})?)\b/i);
    if (multiMatch) {
      const qty = Number.parseInt(multiMatch[1], 10);
      const total = parseDollarValue(multiMatch[2]);
      if (qty >= 2 && qty <= 24 && total !== null && total > 0) {
        minQty = qty;
        salePrice = round2(total / qty);
      }
    }
  }

  // 7. Direct sale price ("$1.99", "$3.99/lb", "$4.99 ea", "99¢", "88¢/lb")
  if (salePrice === null && priceText) {
    const isDiscountOnly = /(?:save\s*\$|\$\d+(?:\.\d{1,2})?\s*off|\b\d+%\s*off|on\s*\$\d+)/i.test(priceText);
    if (!isDiscountOnly) {
      const directDollar = priceText.match(/\$(\d+(?:\.\d{1,2})?)(?:\s*(?:\/|\s*per\s*)(?:lb|ea|each|pkg|oz))?/i);
      if (directDollar) {
        salePrice = parseDollarValue(directDollar[1]);
      } else {
        const directCents = priceText.match(/\b(\d{1,2})\s*(?:¢|cents?\b)/i);
        if (directCents) {
          const cents = Number.parseInt(directCents[1], 10);
          if (cents > 0 && cents < 100) salePrice = round2(cents / 100);
        }
      }
    }
  }

  // 8. Check for "Save $X on $Y" threshold to derive percent off
  const spendThreshold =
    combined.match(/save\s*\$(\d+(?:\.\d{1,2})?)\s*(?:when\s+you\s+spend|on)\s*\$(\d+(?:\.\d{1,2})?)/i) ??
    combined.match(/\$(\d+(?:\.\d{1,2})?)\s*off\s*(?:when\s+you\s+spend|on|your\s+purchase\s+of)\s*\$(\d+(?:\.\d{1,2})?)/i);
  if (spendThreshold) {
    const saveVal = parseDollarValue(spendThreshold[1]);
    const spendVal = parseDollarValue(spendThreshold[2]);
    if (saveVal !== null && spendVal !== null && spendVal > 0 && saveVal <= spendVal) {
      discountAmount = saveVal;
      if (discountPercent === null) {
        discountPercent = round2((saveVal / spendVal) * 100);
      }
    }
  }

  // 9. Cross-compute missing fields when two of (regularPrice, salePrice, discountAmount, discountPercent) are known
  if (regularPrice !== null && salePrice !== null && regularPrice > salePrice) {
    if (discountAmount === null) {
      discountAmount = round2(regularPrice - salePrice);
    }
    if (discountPercent === null) {
      discountPercent = round2(((regularPrice - salePrice) / regularPrice) * 100);
    }
  } else if (regularPrice !== null && discountAmount !== null && salePrice === null && regularPrice > discountAmount) {
    salePrice = round2(regularPrice - discountAmount);
    if (discountPercent === null) {
      discountPercent = round2((discountAmount / regularPrice) * 100);
    }
  } else if (regularPrice !== null && discountPercent !== null && salePrice === null) {
    salePrice = round2(regularPrice * (1 - discountPercent / 100));
    if (discountAmount === null) {
      discountAmount = round2(regularPrice - salePrice);
    }
  } else if (salePrice !== null && discountAmount !== null && regularPrice === null && discountAmount > 0) {
    if (minQty === 1) {
      regularPrice = round2(salePrice + discountAmount);
      if (discountPercent === null && regularPrice > 0) {
        discountPercent = round2((discountAmount / regularPrice) * 100);
      }
    }
  }

  const dealScore = computeDealScore({
    discountPercent,
    discountAmount,
    salePrice,
    minQty,
  });

  return {
    regularPrice,
    salePrice,
    discountAmount,
    discountPercent,
    minQty,
    dealScore,
  };
}

export function computeDealScore(input: {
  discountPercent: number | null;
  discountAmount: number | null;
  salePrice: number | null;
  minQty: number;
}): number {
  let score = 0;
  if (input.discountPercent !== null) {
    score += Math.min(60, input.discountPercent * 1.1);
  }
  if (input.discountAmount !== null) {
    score += Math.min(35, input.discountAmount * 5.5);
  }
  if (input.salePrice !== null && input.salePrice > 0) {
    if (input.salePrice <= 2) score += 18;
    else if (input.salePrice <= 4) score += 12;
    else if (input.salePrice <= 7) score += 6;
    else score += 2;
  }
  if (input.minQty > 2) {
    score -= Math.min(10, (input.minQty - 2) * 3);
  }
  return Math.max(0, Math.min(100, Math.round(score)));
}

/**
 * Normalize a product's brand + title into a stable key for cross-week price history tracking.
 */
export function normalizeItemKey(brand: string | null | undefined, title: string): string {
  const raw = [brand ?? "", title]
    .join(" ")
    .toLowerCase()
    .replace(/&amp;/g, "and")
    .replace(/\b(?:save\s*\$?\d+(?:\.\d+)?|for\s*u|digital\s+coupon|clip|offer|selected\s+varieties|assorted\s+varieties)\b/gi, " ")
    .replace(/\$\d+(?:\.\d{1,2})?(?:\s*off)?/g, " ")
    .replace(/\b\d+\s*%\s*off\b/g, " ")
    .replace(/[^a-z0-9\s]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  const words = raw.split(" ").filter(Boolean);
  const deduped: string[] = [];
  for (const w of words) {
    if (deduped[deduped.length - 1] !== w) {
      deduped.push(w);
    }
  }
  return deduped.slice(0, 8).join("-") || "unknown-item";
}
