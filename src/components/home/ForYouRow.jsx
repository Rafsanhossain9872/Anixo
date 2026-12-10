import { useQuery } from "@tanstack/react-query";
import AnimeRow from "./AnimeRow";
import { useAuth } from "../../hooks/useAuth";

// "For You" homepage row (Phase 1, 2026-12-10): personalized from the
// user's watchlist against the SEO D1 catalog pools served by the
// /api/for-you Pages Function (KV blob, no AI cost, no Render).
// Guests get a popular+recent blend. Fail-soft: on any error or empty
// result the row renders nothing — the homepage never breaks.
export default function ForYouRow() {
  const { globalWatchlist } = useAuth();

  const watchlist = (globalWatchlist || []).map(item => ({
    id: item.animeId,
    status: item.status,
    score: item.score || 0,
  }));

  const { data, isLoading } = useQuery({
    queryKey: ["for-you", watchlist.length],
    queryFn: async ({ signal }) => {
      const res = await fetch("/api/for-you", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ watchlist }),
        signal,
      });
      if (!res.ok) return [];
      const json = await res.json();
      return Array.isArray(json?.recommendations) ? json.recommendations : [];
    },
    staleTime: 5 * 60 * 1000,
    retry: false,
  });

  if (!isLoading && (!data || data.length === 0)) return null;

  return (
    <AnimeRow
      title="For You"
      subtitle="Based on your watchlist"
      data={data || []}
      isLoading={isLoading}
      limit={16}
      cardVariant="anixo"
    />
  );
}
