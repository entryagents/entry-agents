"use client";

import { useState } from "react";
import {
  Area,
  Bar,
  CartesianGrid,
  ComposedChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";

export interface DailyChatActivityPoint {
  date: string;
  label: string;
  chats: number;
  messages: number;
  runs: number;
}

function formatCount(n: number): string {
  return Math.round(n).toLocaleString("en-US");
}

function ChatActivityTooltip({
  active,
  payload,
}: {
  active?: boolean;
  payload?: Array<{ payload?: DailyChatActivityPoint }>;
}) {
  const row = payload?.[0]?.payload;
  if (!active || !row) return null;

  return (
    <div className="min-w-[172px] rounded-lg border border-border bg-popover/95 p-3 text-xs shadow-md backdrop-blur-xs">
      <p className="mb-2 font-mono font-medium text-foreground">{row.date}</p>
      <div className="space-y-1 font-mono tabular-nums">
        <div className="flex justify-between gap-4">
          <span className="font-sans text-muted-foreground">Messages</span>
          <span className="font-medium text-foreground">
            {formatCount(row.messages)}
          </span>
        </div>
        <div className="flex justify-between gap-4">
          <span className="font-sans text-muted-foreground">Workflow runs</span>
          <span className="text-emerald-600 dark:text-emerald-400">
            {formatCount(row.runs)}
          </span>
        </div>
        <div className="flex justify-between gap-4">
          <span className="font-sans text-muted-foreground">New chats</span>
          <span className="text-muted-foreground">
            {formatCount(row.chats)}
          </span>
        </div>
      </div>
    </div>
  );
}

export function ChatsActivityChart({
  data,
}: {
  data: DailyChatActivityPoint[];
}) {
  const [mode, setMode] = useState<"messages" | "chats">("messages");

  if (data.length === 0) return null;

  return (
    <div className="overflow-hidden rounded-xl border border-border bg-card">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-4 py-3">
        <div>
          <h3 className="text-sm font-medium text-foreground">
            Daily chat activity (14d)
          </h3>
          <p className="text-xs text-muted-foreground">
            Messages, workflow runs, and new conversations per day (UTC)
          </p>
        </div>

        <div className="flex items-center gap-0.5 rounded-lg border border-border/80 bg-muted/20 p-0.5 text-xs">
          <button
            type="button"
            onClick={() => setMode("messages")}
            className={`rounded-md px-2.5 py-1 font-medium transition-colors duration-150 ${
              mode === "messages"
                ? "bg-background text-foreground shadow-xs"
                : "text-muted-foreground hover:text-foreground"
            }`}
          >
            Messages &amp; runs
          </button>
          <button
            type="button"
            onClick={() => setMode("chats")}
            className={`rounded-md px-2.5 py-1 font-medium transition-colors duration-150 ${
              mode === "chats"
                ? "bg-background text-foreground shadow-xs"
                : "text-muted-foreground hover:text-foreground"
            }`}
          >
            New chats
          </button>
        </div>
      </div>

      <div className="p-4">
        <div className="h-56 w-full">
          <ResponsiveContainer width="100%" height="100%">
            <ComposedChart
              data={data}
              margin={{ top: 8, right: 12, left: 4, bottom: 0 }}
            >
              <defs>
                <linearGradient id="chatsRunFill" x1="0" y1="0" x2="0" y2="1">
                  <stop offset="5%" stopColor="#10b981" stopOpacity={0.25} />
                  <stop offset="95%" stopColor="#10b981" stopOpacity={0.02} />
                </linearGradient>
              </defs>
              <CartesianGrid
                stroke="var(--border)"
                strokeDasharray="3 3"
                strokeOpacity={0.55}
                vertical={false}
              />
              <XAxis
                dataKey="label"
                tick={{ fill: "var(--muted-foreground)", fontSize: 11 }}
                axisLine={false}
                tickLine={false}
              />
              <YAxis
                tick={{ fill: "var(--muted-foreground)", fontSize: 11 }}
                axisLine={false}
                tickLine={false}
                width={56}
                tickFormatter={(v: number) => formatCount(v)}
              />
              <Tooltip
                cursor={{ fill: "var(--muted)", fillOpacity: 0.35 }}
                content={<ChatActivityTooltip />}
              />
              {mode === "messages" ? (
                <>
                  <Bar
                    dataKey="messages"
                    fill="#78716c"
                    fillOpacity={0.65}
                    radius={[3, 3, 0, 0]}
                    maxBarSize={24}
                  />
                  <Area
                    type="monotone"
                    dataKey="runs"
                    stroke="#10b981"
                    strokeWidth={2}
                    fill="url(#chatsRunFill)"
                    activeDot={{ r: 4, strokeWidth: 0 }}
                  />
                </>
              ) : (
                <Bar
                  dataKey="chats"
                  fill="#10b981"
                  radius={[3, 3, 0, 0]}
                  maxBarSize={26}
                />
              )}
            </ComposedChart>
          </ResponsiveContainer>
        </div>
      </div>
    </div>
  );
}
