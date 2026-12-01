"use client";

import {
  Bar,
  BarChart,
  CartesianGrid,
  Cell,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";

export interface FeedbackChartItem {
  category: "bug" | "feature" | "general";
  sentiment: "love" | "good" | "neutral" | "bad";
  status: "new" | "reviewed" | "resolved" | "archived";
}

interface ChartBucket {
  key: string;
  label: string;
  count: number;
  sharePct: number;
  color: string;
}

function BucketTooltip({
  active,
  payload,
}: {
  active?: boolean;
  payload?: Array<{ payload?: ChartBucket }>;
}) {
  const row = payload?.[0]?.payload;
  if (!active || !row) return null;

  return (
    <div className="min-w-[164px] rounded-lg border border-border bg-popover/95 p-3 text-xs shadow-md backdrop-blur-xs">
      <p className="mb-1.5 font-medium text-foreground">{row.label}</p>
      <div className="space-y-1 font-mono tabular-nums">
        <div className="flex items-center justify-between gap-4">
          <span className="font-sans text-muted-foreground">Submissions</span>
          <span className="font-medium text-foreground">
            {row.count.toLocaleString("en-US")}
          </span>
        </div>
        <div className="flex items-center justify-between gap-4">
          <span className="font-sans text-muted-foreground">Share</span>
          <span className="text-muted-foreground">
            {row.sharePct.toFixed(1)}%
          </span>
        </div>
      </div>
    </div>
  );
}

export function FeedbackSentimentChart({
  items,
}: {
  items: FeedbackChartItem[];
}) {
  if (items.length === 0) return null;

  const total = items.length;
  const countBySentiment = { love: 0, good: 0, neutral: 0, bad: 0 };
  const countByCategory = { bug: 0, feature: 0, general: 0 };

  for (const item of items) {
    if (item.sentiment in countBySentiment) {
      countBySentiment[item.sentiment] += 1;
    }
    if (item.category in countByCategory) {
      countByCategory[item.category] += 1;
    }
  }

  const sentimentData: ChartBucket[] = [
    {
      key: "love",
      label: "Loved it",
      count: countBySentiment.love,
      sharePct: (countBySentiment.love / total) * 100,
      color: "#10b981",
    },
    {
      key: "good",
      label: "Good",
      count: countBySentiment.good,
      sharePct: (countBySentiment.good / total) * 100,
      color: "#78716c",
    },
    {
      key: "neutral",
      label: "Neutral",
      count: countBySentiment.neutral,
      sharePct: (countBySentiment.neutral / total) * 100,
      color: "#a8a29e",
    },
    {
      key: "bad",
      label: "Needs work",
      count: countBySentiment.bad,
      sharePct: (countBySentiment.bad / total) * 100,
      color: "#f59e0b",
    },
  ];

  const categoryData: ChartBucket[] = [
    {
      key: "bug",
      label: "Bug reports",
      count: countByCategory.bug,
      sharePct: (countByCategory.bug / total) * 100,
      color: "#ef4444",
    },
    {
      key: "feature",
      label: "Feature requests",
      count: countByCategory.feature,
      sharePct: (countByCategory.feature / total) * 100,
      color: "#10b981",
    },
    {
      key: "general",
      label: "General",
      count: countByCategory.general,
      sharePct: (countByCategory.general / total) * 100,
      color: "#78716c",
    },
  ];

  const positivePct =
    ((countBySentiment.love + countBySentiment.good) / total) * 100;

  return (
    <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
      <div className="overflow-hidden rounded-xl border border-border bg-card">
        <div className="flex items-center justify-between gap-2 border-b border-border px-4 py-3">
          <div>
            <h2 className="text-sm font-medium text-foreground">
              Sentiment distribution
            </h2>
            <p className="text-xs text-muted-foreground">
              User mood across all submitted feedback
            </p>
          </div>
          <span className="font-mono text-xs tabular-nums text-emerald-600 dark:text-emerald-400">
            {positivePct.toFixed(1)}% positive
          </span>
        </div>
        <div className="p-4">
          <div className="h-44 w-full">
            <ResponsiveContainer width="100%" height="100%">
              <BarChart
                data={sentimentData}
                layout="vertical"
                margin={{ top: 4, right: 16, left: 4, bottom: 0 }}
              >
                <CartesianGrid
                  stroke="var(--border)"
                  strokeDasharray="3 3"
                  strokeOpacity={0.55}
                  horizontal={false}
                />
                <XAxis
                  type="number"
                  allowDecimals={false}
                  tick={{ fill: "var(--muted-foreground)", fontSize: 11 }}
                  axisLine={false}
                  tickLine={false}
                  tickFormatter={(v: number) =>
                    Math.round(v).toLocaleString("en-US")
                  }
                />
                <YAxis
                  type="category"
                  dataKey="label"
                  width={84}
                  tick={{ fill: "var(--muted-foreground)", fontSize: 11 }}
                  axisLine={false}
                  tickLine={false}
                />
                <Tooltip
                  cursor={{ fill: "var(--muted)", fillOpacity: 0.35 }}
                  content={<BucketTooltip />}
                />
                <Bar dataKey="count" radius={[0, 4, 4, 0]} maxBarSize={20}>
                  {sentimentData.map((row) => (
                    <Cell key={row.key} fill={row.color} />
                  ))}
                </Bar>
              </BarChart>
            </ResponsiveContainer>
          </div>
        </div>
      </div>

      <div className="overflow-hidden rounded-xl border border-border bg-card">
        <div className="flex items-center justify-between gap-2 border-b border-border px-4 py-3">
          <div>
            <h2 className="text-sm font-medium text-foreground">
              Category breakdown
            </h2>
            <p className="text-xs text-muted-foreground">
              Volume of bugs, feature requests, and general notes
            </p>
          </div>
          <span className="font-mono text-xs tabular-nums text-muted-foreground">
            {total.toLocaleString("en-US")} total
          </span>
        </div>
        <div className="p-4">
          <div className="h-44 w-full">
            <ResponsiveContainer width="100%" height="100%">
              <BarChart
                data={categoryData}
                layout="vertical"
                margin={{ top: 4, right: 16, left: 4, bottom: 0 }}
              >
                <CartesianGrid
                  stroke="var(--border)"
                  strokeDasharray="3 3"
                  strokeOpacity={0.55}
                  horizontal={false}
                />
                <XAxis
                  type="number"
                  allowDecimals={false}
                  tick={{ fill: "var(--muted-foreground)", fontSize: 11 }}
                  axisLine={false}
                  tickLine={false}
                  tickFormatter={(v: number) =>
                    Math.round(v).toLocaleString("en-US")
                  }
                />
                <YAxis
                  type="category"
                  dataKey="label"
                  width={104}
                  tick={{ fill: "var(--muted-foreground)", fontSize: 11 }}
                  axisLine={false}
                  tickLine={false}
                />
                <Tooltip
                  cursor={{ fill: "var(--muted)", fillOpacity: 0.35 }}
                  content={<BucketTooltip />}
                />
                <Bar dataKey="count" radius={[0, 4, 4, 0]} maxBarSize={22}>
                  {categoryData.map((row) => (
                    <Cell key={row.key} fill={row.color} />
                  ))}
                </Bar>
              </BarChart>
            </ResponsiveContainer>
          </div>
        </div>
      </div>
    </div>
  );
}
