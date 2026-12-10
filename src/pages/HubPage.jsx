import { useMemo } from "react";
import { useParams, Link } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { getBrowseAnime } from "../services/api";
import { searchStateToBrowseVariables } from "../utils/searchQueryAdapter";
import Navbar from "../components/layout/Navbar";
import Footer from "../components/layout/Footer";
import AnimeCard from "../components/common/AnimeCard";
import SkeletonCard from "../components/common/SkeletonCard";

/**
 * HubPage — React side of the SEO hub routes (/genre/:slug,
 * /season/:slug, /format/:slug, /top-airing, /trending, /popular).
 *
 * The edge renderer (functions/_lib/hubs.js) already serves correct
 * SSR HTML for these URLs, but without a matching React <Route> the
 * SPA fell through to NotFound after hydration — Googlebot's JS pass
 * (WRS) saw "404 PAGE NOT FOUND" on every hub URL. This page renders
 * the same listing the SSR payload describes, reusing the Browse
 * grid/card and the existing browse API variables, so the hydrated
 * DOM agrees with the server-rendered HTML.
 */

// Mirrors functions/_lib/hubs.js GENRE_NAMES (AniList vocabulary).
const GENRE_BY_SLUG = {
  action: "Action", adventure: "Adventure", "avant-garde": "Avant Garde",
  "award-winning": "Award Winning", comedy: "Comedy", drama: "Drama",
  ecchi: "Ecchi", erotica: "Erotica", fantasy: "Fantasy", horror: "Horror",
  "mahou-shoujo": "Mahou Shoujo", mecha: "Mecha", music: "Music",
  mystery: "Mystery", psychological: "Psychological", romance: "Romance",
  "sci-fi": "Sci-Fi", "slice-of-life": "Slice of Life", sports: "Sports",
  supernatural: "Supernatural", suspense: "Suspense", thriller: "Thriller",
};

// Mirrors functions/_lib/hubs.js FORMAT_HUBS.
const FORMAT_BY_SLUG = {
  tv: { format: "TV", label: "TV Anime Series" },
  movie: { format: "MOVIE", label: "Anime Movies" },
  ova: { format: "OVA", label: "OVA Anime" },
  ona: { format: "ONA", label: "ONA Anime" },
  special: { format: "SPECIAL", label: "Anime Specials" },
  "tv-short": { format: "TV_SHORT", label: "TV Short Anime" },
};

const FIXED_HUBS = {
  airing: { heading: "Top Airing Anime", filters: { status: "RELEASING", sort: "TRENDING_DESC" } },
  trending: { heading: "Trending Anime", filters: { sort: "TRENDING_DESC" } },
  popular: { heading: "Most Popular Anime", filters: { sort: "POPULARITY_DESC" } },
};

export function hubConfig(kind, slug) {
  if (kind === "genre") {
    const name = GENRE_BY_SLUG[slug];
    if (!name) return null;
    return {
      heading: `Best ${name} Anime`,
      filters: { genre: [name], sort: "POPULARITY_DESC" },
    };
  }
  if (kind === "season") {
    const match = /^(winter|spring|summer|fall)-(\d{4})$/.exec(String(slug || ""));
    if (!match) return null;
    const season = match[1].toUpperCase();
    const label = `${match[1].charAt(0).toUpperCase()}${match[1].slice(1)} ${match[2]}`;
    return {
      heading: `${label} Anime`,
      filters: { season, year: match[2], sort: "POPULARITY_DESC" },
    };
  }
  if (kind === "format") {
    const entry = FORMAT_BY_SLUG[slug];
    if (!entry) return null;
    return {
      heading: entry.label,
      filters: { format: [entry.format], sort: "POPULARITY_DESC" },
    };
  }
  return FIXED_HUBS[kind] || null;
}

export default function HubPage({ kind }) {
  const { slug } = useParams();
  const config = useMemo(() => hubConfig(kind, slug), [kind, slug]);

  const variables = useMemo(
    () => (config
      ? searchStateToBrowseVariables({ filters: { ...config.filters, page: 1 } }, { defaultPerPage: 48 })
      : null),
    [config],
  );

  const { data: result, isLoading } = useQuery({
    queryKey: ["hub", kind, slug],
    queryFn: ({ signal }) => getBrowseAnime(variables, signal),
    enabled: Boolean(variables),
    staleTime: 1000 * 60 * 5,
  });

  const animeList = result?.media || [];

  return (
    <div className="min-h-screen bg-[#050505] text-white font-sans flex flex-col">
      <Navbar />
      <main className="flex-grow w-full max-w-[1600px] mx-auto px-4 sm:px-6 py-10">
        <h1 className="text-3xl sm:text-4xl font-black tracking-tight mb-2">
          {config ? config.heading : "Anime"}
        </h1>
        <p className="text-white/40 text-sm mb-10">
          Watch subbed &amp; dubbed anime online in HD on TenZora.{" "}
          <Link to="/browse" className="text-white/70 underline underline-offset-4 hover:text-white">
            Browse all anime
          </Link>
        </p>
        {isLoading ? (
          <div className="grid grid-cols-2 gap-x-5 gap-y-10 opacity-40 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6">
            {Array.from({ length: 24 }).map((_, i) => <SkeletonCard key={i} />)}
          </div>
        ) : animeList.length > 0 ? (
          <div className="grid grid-cols-2 gap-x-5 gap-y-10 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6">
            {animeList.map((anime) => (
              <div key={anime.id} className="relative min-w-0 text-center [&_h3]:!text-center">
                <AnimeCard anime={anime} variant="anixo" />
              </div>
            ))}
          </div>
        ) : (
          <p className="text-white/40 text-sm py-20 text-center">
            No titles to show right now.{" "}
            <Link to="/browse" className="text-white/70 underline underline-offset-4 hover:text-white">
              Browse all anime
            </Link>
          </p>
        )}
      </main>
      <Footer />
    </div>
  );
}
