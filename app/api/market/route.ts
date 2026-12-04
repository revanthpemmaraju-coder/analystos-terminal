import { NextRequest, NextResponse } from "next/server";
import { fetchQuote, searchStocks } from "@/lib/market-data";

const anthropicKey = process.env.ANTHROPIC_API_KEY || "";

function generateFallbackData(
  ticker: string,
  name: string,
  assetClass: "Stock" | "ETF" | "REIT" | "Closed-End Fund" | "Mutual Fund",
  _quote: any
) {
  const metricLabels: Record<string, string[]> = {
    Stock: ["PRICE_TO_EARNINGS", "PRICE_TO_BOOK", "EV_TO_EBITDA", "RETURN_ON_EQUITY", "DEBT_TO_EQUITY", "MARKET_CAP"],
    ETF: ["EXPENSE_RATIO", "NET_ASSETS_AUM", "PREMIUM_DISCOUNT_TO_NAV", "DIVIDEND_YIELD", "TRACKING_ERROR", "PORTFOLIO_TURNOVER"],
    REIT: ["PRICE_TO_FFO", "PRICE_TO_NAV", "CAP_RATE", "OCCUPANCY_RATE", "NET_DEBT_TO_EBITDA", "DIVIDEND_YIELD"],
    "Closed-End Fund": ["NAV_DISCOUNT", "DISTRIBUTION_RATE", "PORTFOLIO_LEVERAGE", "EXPENSE_RATIO", "NET_ASSETS", "RETURN_OF_CAPITAL"],
    "Mutual Fund": ["EXPENSE_RATIO", "NET_ASSETS_AUM", "MORNINGSTAR_RATING", "PORTFOLIO_TURNOVER", "SHARPE_RATIO", "MIN_INVESTMENT"]
  };

  return {
    overviewTitle: "FUNDAMENTAL_DATA_STATUS",
    overviewText: `A live quote is available for ${name} (${ticker}), but verified fundamental statements and fund-specific disclosures are not connected to this analysis. Do not treat the quote as a substitute for financial statements.`,
    verdictTitle: "VALUATION_STATUS",
    verdictText: "A defensible valuation cannot be produced until verified financial statements, relevant fund disclosures, and comparable historical data are available.",
    risksTitle: "ANALYSIS_LIMITATIONS",
    risksText: "Key risks, financial condition, valuation multiples, and operating trends have not been independently verified in this response. Review primary filings and issuer disclosures before making an investment decision.",
    redFlagsTitle: "DATA_TO_VERIFY",
    redFlags: [
      "Latest audited and interim financial statements",
      "Issuer filings and material disclosures",
      "Relevant valuation inputs and historical series"
    ],
    metrics: (metricLabels[assetClass] || metricLabels.Stock).map((label) => ({
      label,
      val: "N/A",
      desc: "Verified fundamentals data source not connected"
    }))
  };
}

export async function GET(req: NextRequest) {
  try {
    const { searchParams } = new URL(req.url);
    const ticker = searchParams.get("ticker")?.toUpperCase() || "";

    if (ticker) {
      const quote = await fetchQuote(ticker);
      if (!quote) {
        return NextResponse.json({ error: "Symbol not found" }, { status: 404 });
      }

      // 1. Resolve asset class and cleaner name via search lookups
      let assetClass: "Stock" | "ETF" | "REIT" | "Closed-End Fund" | "Mutual Fund" = "Stock";
      let longName = quote.name;

      try {
        const searchResults = await searchStocks(ticker);
        const matched = searchResults.find(
          (r) =>
            r.symbol.toUpperCase().replace(/\.(NS|BO|NSE|BSE)$/i, "") ===
            ticker.replace(/\.(NS|BO|NSE|BSE)$/i, "")
        ) || searchResults[0];

        if (matched) {
          assetClass = (matched.assetClass as any) || "Stock";
          longName = matched.name || quote.name;
        }
      } catch (err) {
        console.warn("Search lookup failed during asset class resolution:", err);
      }

      // 2. Generate framework metadata (Claude system or fallback)
      let finalData: any = null;

      if (anthropicKey && anthropicKey !== "your-api-key-here") {
        try {
          const response = await fetch("https://api.anthropic.com/v1/messages", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "x-api-key": anthropicKey,
              "anthropic-version": "2023-06-01",
            },
            body: JSON.stringify({
              model: "claude-3-5-sonnet-20241022",
              max_tokens: 1000,
              system: `You are an institutional financial analyst. Identify and analyze the given ticker based on its asset class: ${assetClass}.
   
Generate a JSON response matching the schema below.
   
RESPONSE SCHEMA:
{
  "overviewTitle": "section title (e.g. FUND_MANDATE_&_OBJECTIVE)",
  "overviewText": "concise, institutional-grade description",
  "verdictTitle": "section title (e.g. PERFORMANCE_&_NAV_TRACKING)",
  "verdictText": "concise valuation or performance evaluation",
  "risksTitle": "section title (e.g. TRACKING_ERROR_&_MARKET_RISKS)",
  "risksText": "concise description of key risks",
  "redFlagsTitle": "section title (e.g. RISK_MONITOR_&_DISCLOSURES)",
  "redFlags": ["red flag 1", "red flag 2", ...],
  "metrics": [
    { "label": "METRIC_1", "val": "value", "desc": "description" },
    ... (exactly 6 metrics)
  ]
}

Rules:
- For Stock, generate metrics like: P/E, P/B, EV/EBITDA, ROE, Debt/Equity, Market Cap.
- For ETF, generate metrics like: Expense Ratio, Net Assets (AUM), Premium/Discount to NAV, Dividend Yield, Tracking Error, Portfolio Turnover.
- For REIT, generate metrics like: Price/FFO, Price/NAV, Cap Rate, Occupancy Rate, Net Debt/EBITDA, Dividend Yield.
- For Closed-End Fund, generate metrics like: NAV Premium/Discount, Distribution Rate, Portfolio Leverage, Expense Ratio, Net Assets, Return of Capital %.
- For Mutual Fund, generate metrics like: Expense Ratio, Net Assets, Morningstar Rating, Portfolio Turnover, Sharpe Ratio, Min Investment.
- Keep values realistic for the ticker: ${ticker} (${longName}) at current price ${quote.currency === "INR" ? "₹" : "$"}${quote.price}.
- All text must be highly professional, institutional-grade financial analysis.
- Return ONLY the raw JSON object. Do not include markdown code block syntax.`,
              messages: [{ role: "user", content: `Generate analysis for ticker ${ticker} (${longName})` }],
            }),
          });

          if (response.ok) {
            const resData = await response.json();
            const text = resData.content?.[0]?.text || "";
            const jsonStart = text.indexOf("{");
            const jsonEnd = text.lastIndexOf("}");
            if (jsonStart !== -1 && jsonEnd !== -1) {
              finalData = JSON.parse(text.slice(jsonStart, jsonEnd + 1));
            }
          }
        } catch (err) {
          console.warn("Failed to fetch custom analysis from Claude:", err);
        }
      }

      if (!finalData) {
        finalData = generateFallbackData(quote.displaySymbol, longName, assetClass, quote);
      }

      // No fundamentals/disclosures feed is supplied to this route. Never display
      // model-generated or hardcoded numeric fundamentals as verified metrics.
      const metricLabels: Record<string, string[]> = {
        Stock: ["PRICE_TO_EARNINGS", "PRICE_TO_BOOK", "EV_TO_EBITDA", "RETURN_ON_EQUITY", "DEBT_TO_EQUITY", "MARKET_CAP"],
        ETF: ["EXPENSE_RATIO", "NET_ASSETS_AUM", "PREMIUM_DISCOUNT_TO_NAV", "DIVIDEND_YIELD", "TRACKING_ERROR", "PORTFOLIO_TURNOVER"],
        REIT: ["PRICE_TO_FFO", "PRICE_TO_NAV", "CAP_RATE", "OCCUPANCY_RATE", "NET_DEBT_TO_EBITDA", "DIVIDEND_YIELD"],
        "Closed-End Fund": ["NAV_DISCOUNT", "DISTRIBUTION_RATE", "PORTFOLIO_LEVERAGE", "EXPENSE_RATIO", "NET_ASSETS", "RETURN_OF_CAPITAL"],
        "Mutual Fund": ["EXPENSE_RATIO", "NET_ASSETS_AUM", "MORNINGSTAR_RATING", "PORTFOLIO_TURNOVER", "SHARPE_RATIO", "MIN_INVESTMENT"]
      };
      finalData.metrics = (metricLabels[assetClass] || metricLabels.Stock).map((label) => ({
        label,
        val: "N/A",
        desc: "Verified fundamentals data source not connected"
      }));

      return NextResponse.json({
        ticker: quote.displaySymbol,
        name: longName,
        price: quote.price,
        change: quote.change,
        changePercent: quote.changePercent,
        vol: quote.volume ? `${(quote.volume / 1_000_000).toFixed(1)}M` : "N/A",
        high52: quote.fiftyTwoWeekHigh ?? quote.dayHigh,
        low52: quote.fiftyTwoWeekLow ?? quote.dayLow,
        currency: quote.currency,
        exchange: quote.exchange,
        assetClass,
        ...finalData,
      });
    }

    const defaults = ["RELIANCE", "TCS", "HDFCBANK", "INFY"];
    const profiles = await Promise.all(
      defaults.map(async (sym) => {
        const q = await fetchQuote(sym);
        if (!q) return null;
        const fallback = generateFallbackData(q.displaySymbol, q.name, "Stock", q);
        return {
          ticker: q.displaySymbol,
          name: q.name,
          price: q.price,
          change: q.change,
          changePercent: q.changePercent,
          vol: q.volume ? `${(q.volume / 1_000_000).toFixed(1)}M` : "N/A",
          high52: q.fiftyTwoWeekHigh ?? q.dayHigh,
          low52: q.fiftyTwoWeekLow ?? q.dayLow,
          currency: q.currency,
          exchange: q.exchange,
          assetClass: "Stock",
          ...fallback,
        };
      })
    );

    return NextResponse.json(profiles.filter(Boolean));
  } catch (err) {
    console.error("Market API route failed:", err);
    return new NextResponse("Internal Server Error", { status: 500 });
  }
}

