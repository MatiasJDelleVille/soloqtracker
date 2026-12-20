import { getCachedMatches, cacheMatches, getCachedStats, setCachedStats } from "./kv";
import type { TftLobbyPlayer, TftMatch } from "./tft";

const PLATFORM_TO_REGION: Record<string, string> = {
  na1: "americas",
  br1: "americas",
  la1: "americas",
  la2: "americas",
  oc1: "americas",
  euw1: "europe",
  eun1: "europe",
  tr1: "europe",
  ru: "europe",
  kr: "asia",
  jp1: "asia",
};

export const PLATFORMS = Object.keys(PLATFORM_TO_REGION);

// Raw match blobs (tens of KB each) don't need to live forever — only the
// small derived "tft-meta" entries do, for season-long stats. Bounding these
// is what keeps Redis storage from growing without end.
const RAW_MATCH_BLOB_TTL_SECONDS = 90 * 24 * 60 * 60;

function platformToRegion(platform: string): string {
  const region = PLATFORM_TO_REGION[platform];
  if (!region) throw new Error(`Unknown platform: ${platform}`);
  return region;
}

function apiKey(): string {
  const key = process.env.RIOT_API_KEY;
  if (!key) throw new Error("RIOT_API_KEY no está configurada");
  return key;
}

function tftApiKey(): string {
  const key = process.env.RIOT_TFT_API_KEY;
  if (!key) throw new Error("RIOT_TFT_API_KEY no está configurada");
  return key;
}

const RIOT_MAX_ATTEMPTS = 3;

async function riotFetch(url: string, key: string = apiKey()) {
  let lastError: Error | null = null;
  for (let attempt = 1; attempt <= RIOT_MAX_ATTEMPTS; attempt++) {
    try {
      const res = await fetch(url, {
        headers: { "X-Riot-Token": key },
        next: { revalidate: 0 },
      });
      if (res.ok) return res.json();

      // Riot's gateway (Cloudflare) sometimes times out or hiccups; those are
      // transient, so retry them. 4xx (including 429) are not retried here.
      if (res.status >= 500 && attempt < RIOT_MAX_ATTEMPTS) {
        await new Promise((resolve) => setTimeout(resolve, 400 * attempt));
        continue;
      }
      const body = await res.text();
      // Gateway errors come back as a full HTML page; don't surface that.
      const detail = body.trimStart().startsWith("<") ? "" : `: ${body}`;
      throw new Error(`Riot API ${res.status}${detail}`);
    } catch (err) {
      lastError = err instanceof Error ? err : new Error(String(err));
      // Only network-level failures (fetch itself throwing) are retried here;
      // an HTTP error thrown above has already exhausted its attempts.
      if (lastError.message.startsWith("Riot API ") || attempt === RIOT_MAX_ATTEMPTS) throw lastError;
      await new Promise((resolve) => setTimeout(resolve, 400 * attempt));
    }
  }
  throw lastError ?? new Error("Riot API request failed");
}

export async function getAccountByRiotId(
  gameName: string,
  tagLine: string,
  platform: string,
  key?: string
) {
  const region = platformToRegion(platform);
  return riotFetch(
    `https://${region}.api.riotgames.com/riot/account/v1/accounts/by-riot-id/${encodeURIComponent(
      gameName
    )}/${encodeURIComponent(tagLine)}`,
    key
  ) as Promise<{ puuid: string; gameName: string; tagLine: string }>;
}

export async function getSummonerProfile(puuid: string, platform: string) {
  const summoner = (await riotFetch(
    `https://${platform}.api.riotgames.com/lol/summoner/v4/summoners/by-puuid/${puuid}`
  )) as { profileIconId: number; summonerLevel: number };
  return summoner;
}

/** Newest ranked SoloQ match id only: a cheap way to tell if a player has played. */
export async function getLatestRankedMatchId(puuid: string, platform: string) {
  const region = platformToRegion(platform);
  const ids = (await riotFetch(
    `https://${region}.api.riotgames.com/lol/match/v5/matches/by-puuid/${puuid}/ids?queue=420&start=0&count=1`
  )) as string[];
  return ids[0] ?? null;
}

/** Same idea for TFT. The newest id of any queue is enough to detect activity. */
export async function getLatestTftMatchId(puuid: string, platform: string) {
  const region = platformToRegion(platform);
  const ids = (await riotFetch(
    `https://${region}.api.riotgames.com/tft/match/v1/matches/by-puuid/${puuid}/ids?count=1`,
    tftApiKey()
  )) as string[];
  return ids[0] ?? null;
}

let cachedDdragonVersion: string | null = null;

export async function getLatestDdragonVersion() {
  if (cachedDdragonVersion) return cachedDdragonVersion;
  const res = await fetch("https://ddragon.leagueoflegends.com/api/versions.json");
  const versions = (await res.json()) as string[];
  cachedDdragonVersion = versions[0];
  return cachedDdragonVersion;
}

let cachedChampionMap: Record<number, string> | null = null;

/** Maps championId -> Data Dragon champion key (e.g. 62 -> "MonkeyKing"), needed
 * because a few champion names don't match their ddragon asset key directly. */
export async function getChampionMap(): Promise<Record<number, string>> {
  if (cachedChampionMap) return cachedChampionMap;
  const version = await getLatestDdragonVersion();
  const res = await fetch(
    `https://ddragon.leagueoflegends.com/cdn/${version}/data/en_US/champion.json`
  );
  const data = (await res.json()) as { data: Record<string, { key: string; id: string }> };
  const map: Record<number, string> = {};
  for (const champ of Object.values(data.data)) {
    map[Number(champ.key)] = champ.id;
  }
  cachedChampionMap = map;
  return map;
}

let cachedSummonerSpellMap: Record<number, string> | null = null;

/** Maps summoner spell key (e.g. 4 -> "SummonerFlash") to its Data Dragon icon file name. */
async function getSummonerSpellMap(): Promise<Record<number, string>> {
  if (cachedSummonerSpellMap) return cachedSummonerSpellMap;
  const version = await getLatestDdragonVersion();
  const res = await fetch(
    `https://ddragon.leagueoflegends.com/cdn/${version}/data/en_US/summoner.json`
  );
  const data = (await res.json()) as { data: Record<string, { key: string; image: { full: string } }> };
  const map: Record<number, string> = {};
  for (const spell of Object.values(data.data)) {
    map[Number(spell.key)] = spell.image.full;
  }
  cachedSummonerSpellMap = map;
  return map;
}

export type RuneIcons = {
  keystone: string | null;
  secondaryStyleIcon: string | null;
};

let cachedRunesById: Record<number, string> | null = null;
let cachedStyleIconById: Record<number, string> | null = null;

async function loadRunesReforged() {
  if (cachedRunesById && cachedStyleIconById) return;
  const version = await getLatestDdragonVersion();
  const res = await fetch(
    `https://ddragon.leagueoflegends.com/cdn/${version}/data/en_US/runesReforged.json`
  );
  const styles = (await res.json()) as Array<{
    id: number;
    icon: string;
    slots: Array<{ runes: Array<{ id: number; icon: string }> }>;
  }>;

  const runesById: Record<number, string> = {};
  const styleIconById: Record<number, string> = {};
  for (const style of styles) {
    styleIconById[style.id] = style.icon;
    for (const slot of style.slots) {
      for (const rune of slot.runes) {
        runesById[rune.id] = rune.icon;
      }
    }
  }
  cachedRunesById = runesById;
  cachedStyleIconById = styleIconById;
}

export async function getRuneIconUrl(runeId: number): Promise<string | null> {
  await loadRunesReforged();
  const icon = cachedRunesById?.[runeId];
  return icon ? `https://ddragon.leagueoflegends.com/cdn/img/${icon}` : null;
}

export async function getRuneStyleIconUrl(styleId: number): Promise<string | null> {
  await loadRunesReforged();
  const icon = cachedStyleIconById?.[styleId];
  return icon ? `https://ddragon.leagueoflegends.com/cdn/img/${icon}` : null;
}

/** Stat shard perk ids aren't in Data Dragon's runesReforged.json (only tree
 * runes are), so this uses Community Dragon's stable static asset paths. */
const STAT_SHARD_ICONS: Record<number, string> = {
  5008: "statmodsadaptiveforceicon.png",
  5005: "statmodsattackspeedicon.png",
  5007: "statmodscdrscalingicon.png",
  5002: "statmodsarmoricon.png",
  5003: "statmodsmagicresicon.png",
  5001: "statmodshealthplusicon.png",
  5011: "statmodshealthscalingicon.png",
  5013: "statmodstenacityicon.png",
};

function getStatShardIconUrl(perkId: number): string | null {
  const file = STAT_SHARD_ICONS[perkId];
  return file
    ? `https://raw.communitydragon.org/latest/game/assets/perks/statmods/${file}`
    : null;
}

export async function getRankedEntries(puuid: string, platform: string) {
  const entries = (await riotFetch(
    `https://${platform}.api.riotgames.com/lol/league/v4/entries/by-puuid/${puuid}`
  )) as Array<{
    queueType: string;
    tier: string;
    rank: string;
    leaguePoints: number;
    wins: number;
    losses: number;
  }>;
  return entries.find((e) => e.queueType === "RANKED_SOLO_5x5") ?? null;
}

export type ScoreboardParticipant = {
  puuid: string;
  name: string;
  championIconUrl: string | null;
  kills: number;
  deaths: number;
  assists: number;
  kdaRatio: number;
  cs: number;
  csPerMin: number;
  killParticipation: number;
  teamId: number;
  win: boolean;
  itemIconUrls: string[];
  keystoneIconUrl: string | null;
  secondaryStyleIconUrl: string | null;
  primaryStyleIconUrl: string | null;
  primaryRuneIconUrls: string[];
  secondaryRuneIconUrls: string[];
  statShardIconUrls: string[];
};

export async function getRecentRankedMatches(
  puuid: string,
  platform: string,
  count = 5,
  start = 0
) {
  const region = platformToRegion(platform);
  const matchIds = (await riotFetch(
    `https://${region}.api.riotgames.com/lol/match/v5/matches/by-puuid/${puuid}/ids?queue=420&start=${start}&count=${count}`
  )) as string[];

  const [cachedMatches, championMap, summonerSpellMap] = await Promise.all([
    getCachedMatches(matchIds),
    getChampionMap(),
    getSummonerSpellMap(),
  ]);

  const missingIds = matchIds.filter((id) => !(id in cachedMatches));
  const freshlyFetched = await Promise.all(
    missingIds.map((id) =>
      riotFetch(`https://${region}.api.riotgames.com/lol/match/v5/matches/${id}`)
    )
  );
  const freshById: Record<string, unknown> = {};
  missingIds.forEach((id, i) => {
    freshById[id] = freshlyFetched[i];
  });
  await cacheMatches(freshById, "match", RAW_MATCH_BLOB_TTL_SECONDS);

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const matches = matchIds.map((id) => (cachedMatches[id] ?? freshById[id]) as any);
  await loadRunesReforged();

  return Promise.all(
    matches.map(async (match) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const allParticipants = match.info.participants as any[];
      const participant = allParticipants.find((p) => p.puuid === puuid);

      const teamKills: Record<number, number> = {};
      for (const p of allParticipants) {
        teamKills[p.teamId] = (teamKills[p.teamId] ?? 0) + p.kills;
      }

      const durationMinutes = match.info.gameDuration / 60;

      const ddragonVersion = await getLatestDdragonVersion();

      const participants: ScoreboardParticipant[] = await Promise.all(
        allParticipants.map(async (p) => {
          const cs = p.totalMinionsKilled + p.neutralMinionsKilled;
          const kp =
            teamKills[p.teamId] > 0
              ? Math.round(((p.kills + p.assists) / teamKills[p.teamId]) * 100)
              : 0;

          const primarySelections: number[] =
            p.perks?.styles?.[0]?.selections?.map((s: { perk: number }) => s.perk) ?? [];
          const secondarySelections: number[] =
            p.perks?.styles?.[1]?.selections?.map((s: { perk: number }) => s.perk) ?? [];
          const primaryStyleId = p.perks?.styles?.[0]?.style;
          const secondaryStyleId = p.perks?.styles?.[1]?.style;
          const shardIds: number[] = p.perks?.statPerks
            ? [p.perks.statPerks.offense, p.perks.statPerks.flex, p.perks.statPerks.defense]
            : [];

          const itemIds: number[] = [
            p.item0,
            p.item1,
            p.item2,
            p.item3,
            p.item4,
            p.item5,
            p.item6,
          ].filter((id) => id && id !== 0);

          const [primaryRuneIconUrls, secondaryRuneIconUrls] = await Promise.all([
            Promise.all(primarySelections.map((id) => getRuneIconUrl(id))),
            Promise.all(secondarySelections.map((id) => getRuneIconUrl(id))),
          ]);

          return {
            puuid: p.puuid,
            name: p.riotIdGameName
              ? `${p.riotIdGameName}#${p.riotIdTagline}`
              : p.summonerName || "—",
            championIconUrl: championMap[p.championId]
              ? `https://ddragon.leagueoflegends.com/cdn/${ddragonVersion}/img/champion/${championMap[p.championId]}.png`
              : null,
            summoner1IconUrl: summonerSpellMap[p.summoner1Id]
              ? `https://ddragon.leagueoflegends.com/cdn/${ddragonVersion}/img/spell/${summonerSpellMap[p.summoner1Id]}`
              : null,
            summoner2IconUrl: summonerSpellMap[p.summoner2Id]
              ? `https://ddragon.leagueoflegends.com/cdn/${ddragonVersion}/img/spell/${summonerSpellMap[p.summoner2Id]}`
              : null,
            position: p.individualPosition || p.teamPosition || null,
            kills: p.kills,
            deaths: p.deaths,
            assists: p.assists,
            kdaRatio: Math.round(((p.kills + p.assists) / Math.max(p.deaths, 1)) * 100) / 100,
            cs,
            csPerMin: Math.round((cs / durationMinutes) * 10) / 10,
            killParticipation: kp,
            teamId: p.teamId,
            win: p.win,
            itemIconUrls: itemIds.map(
              (id) => `https://ddragon.leagueoflegends.com/cdn/${ddragonVersion}/img/item/${id}.png`
            ),
            keystoneIconUrl: primaryRuneIconUrls[0] ?? null,
            secondaryStyleIconUrl: secondaryStyleId
              ? await getRuneStyleIconUrl(secondaryStyleId)
              : null,
            primaryStyleIconUrl: primaryStyleId
              ? await getRuneStyleIconUrl(primaryStyleId)
              : null,
            primaryRuneIconUrls: primaryRuneIconUrls.filter((u): u is string => u !== null),
            secondaryRuneIconUrls: secondaryRuneIconUrls.filter((u): u is string => u !== null),
            statShardIconUrls: shardIds
              .map((id) => getStatShardIconUrl(id))
              .filter((u): u is string => u !== null),
          };
        })
      );

      return {
        matchId: match.metadata.matchId,
        win: participant.win,
        championName: participant.championName,
        kills: participant.kills,
        deaths: participant.deaths,
        assists: participant.assists,
        durationSeconds: match.info.gameDuration,
        gameEndTimestamp: match.info.gameEndTimestamp,
        participants,
      };
    })
  );
}

type TftAssetEntry = { name: string; icon: string | null; cost?: number };

type TftAssets = {
  champions: Record<string, TftAssetEntry>;
  items: Record<string, TftAssetEntry>;
  traits: Record<string, TftAssetEntry>;
  companions: Record<string, string | null>;
  // The live set, used to filter out matches from a previous one (Riot's match
  // history keeps last season's ranked games around after a new set launches).
  currentSet: number;
};

const TFT_ASSETS_CACHE_KEY = "tft-assets:v3";
const TFT_ASSETS_TTL_SECONDS = 12 * 60 * 60;

function cdragonGameAssetUrl(path: string | null | undefined): string | null {
  if (!path || path === "None") return null;
  return `https://raw.communitydragon.org/latest/game/${path
    .toLowerCase()
    .replace(/\.tex$/, ".png")}`;
}

function cdragonCompanionIconUrl(loadoutsIcon: string | null | undefined): string | null {
  if (!loadoutsIcon) return null;
  return `https://raw.communitydragon.org/latest/plugins/rcp-be-lol-game-data/global/default/${loadoutsIcon
    .replace("/lol-game-data/assets/", "")
    .toLowerCase()}`;
}

type DdragonTftEntry = {
  id: string;
  name: string;
  cost?: number;
  image: { full: string; icon?: string };
};

async function fetchDdragonTft(version: string, type: "champion" | "trait" | "item") {
  const res = await fetch(
    `https://ddragon.leagueoflegends.com/cdn/${version}/data/en_US/tft-${type}.json`,
    { cache: "no-store" }
  );
  const body = (await res.json()) as { data: Record<string, DdragonTftEntry> };
  return Object.values(body.data).map((entry) => ({
    id: entry.id.split("/").pop()!,
    name: entry.name,
    cost: entry.cost,
    icon: `https://ddragon.leagueoflegends.com/cdn/${version}/img/tft-${type}/${
      entry.image.icon ?? entry.image.full
    }`,
  }));
}

/** The set most champion ids are numbered after (e.g. "DA_19_Ahri" -> 19). */
function setNumberOf(championIds: string[]): number {
  const counts = new Map<number, number>();
  for (const id of championIds) {
    const set = Number(id.match(/\d+/)?.[0]);
    if (set) counts.set(set, (counts.get(set) ?? 0) + 1);
  }
  return [...counts].sort((a, b) => b[1] - a[1])[0]?.[0] ?? 0;
}

/** Community Dragon first: Data Dragon leaves out summoned units (Krug,
 * Sentinel...), so they'd render without an icon and count as 0 gold in the
 * board value MetaTFT shows. But Community Dragon can lag weeks behind a new
 * set, so Data Dragon says which set is live and fills in what's missing. */
async function buildTftAssets(): Promise<TftAssets> {
  const version = await getLatestDdragonVersion();
  const [champions, traits, items] = await Promise.all([
    fetchDdragonTft(version, "champion"),
    fetchDdragonTft(version, "trait"),
    fetchDdragonTft(version, "item"),
  ]);
  const [tftRes, companionsRes] = await Promise.all([
    fetch("https://raw.communitydragon.org/latest/cdragon/tft/en_us.json", { cache: "no-store" }),
    fetch(
      "https://raw.communitydragon.org/latest/plugins/rcp-be-lol-game-data/global/default/v1/companions.json",
      { cache: "no-store" }
    ),
  ]);
  const tft = (await tftRes.json()) as {
    items: Array<{ apiName: string; name: string; icon: string }>;
    sets: Record<
      string,
      {
        champions: Array<{
          apiName: string;
          name: string;
          cost: number;
          squareIcon: string;
          tileIcon: string;
        }>;
        traits: Array<{ apiName: string; name: string; icon: string }>;
      }
    >;
  };
  const companions = (await companionsRes.json()) as Array<{
    contentId: string;
    loadoutsIcon: string;
  }>;

  const currentSet = Math.max(
    setNumberOf(champions.map((c) => c.id)),
    ...Object.keys(tft.sets).map(Number)
  );
  const assets: TftAssets = {
    champions: {},
    items: {},
    traits: {},
    companions: {},
    currentSet,
  };
  for (const item of tft.items) {
    assets.items[item.apiName] = { name: item.name, icon: cdragonGameAssetUrl(item.icon) };
  }
  for (const set of Object.values(tft.sets)) {
    for (const c of set.champions) {
      assets.champions[c.apiName] = {
        name: c.name,
        cost: c.cost,
        icon: cdragonGameAssetUrl(c.squareIcon) ?? cdragonGameAssetUrl(c.tileIcon),
      };
    }
    for (const t of set.traits) {
      assets.traits[t.apiName] = { name: t.name, icon: cdragonGameAssetUrl(t.icon) };
    }
  }
  for (const c of champions) {
    assets.champions[c.id] ??= { name: c.name, cost: c.cost, icon: c.icon };
  }
  for (const t of traits) assets.traits[t.id] ??= { name: t.name, icon: t.icon };
  for (const i of items) assets.items[i.id] ??= { name: i.name, icon: i.icon };
  for (const c of companions) {
    assets.companions[c.contentId] = cdragonCompanionIconUrl(c.loadoutsIcon);
  }
  return assets;
}

let tftAssetsPromise: Promise<TftAssets> | null = null;

/** The raw Community Dragon dataset is ~24MB, so the trimmed lookup built from
 * it is shared in Redis instead of being re-downloaded on every cold start. */
function getTftAssets(): Promise<TftAssets> {
  if (!tftAssetsPromise) {
    tftAssetsPromise = (async () => {
      const cached = await getCachedStats<TftAssets>(TFT_ASSETS_CACHE_KEY);
      if (cached) return cached;
      const built = await buildTftAssets();
      await setCachedStats(TFT_ASSETS_CACHE_KEY, built, TFT_ASSETS_TTL_SECONDS);
      return built;
    })().catch((err) => {
      tftAssetsPromise = null;
      throw err;
    });
  }
  return tftAssetsPromise;
}

/** Exposed so a one-time storage-reclaim pass can tell which cached TFT
 * matches belong to a set that's no longer current. */
export async function getCurrentTftSet(): Promise<number> {
  return (await getTftAssets()).currentSet;
}

export async function getAccountByRiotIdTft(
  gameName: string,
  tagLine: string,
  platform: string
) {
  return getAccountByRiotId(gameName, tagLine, platform, tftApiKey());
}

export async function getTftSummonerProfile(puuid: string, platform: string) {
  return (await riotFetch(
    `https://${platform}.api.riotgames.com/tft/summoner/v1/summoners/by-puuid/${puuid}`,
    tftApiKey()
  )) as { profileIconId: number };
}

export async function getTftRankedEntries(puuid: string, platform: string) {
  const entries = (await riotFetch(
    `https://${platform}.api.riotgames.com/tft/league/v1/by-puuid/${puuid}`,
    tftApiKey()
  )) as Array<{
    queueType: string;
    tier: string;
    rank: string;
    leaguePoints: number;
    wins: number;
    losses: number;
  }>;
  return (
    entries.find((e) => e.queueType === "RANKED_TFT") ??
    entries.find((e) => e.queueType === "RANKED_TFT_DOUBLE_UP") ??
    null
  );
}

type TftRawParticipant = {
  puuid: string;
  riotIdGameName?: string;
  riotIdTagline?: string;
  companion?: { content_ID?: string };
  placement: number;
  level: number;
  last_round: number;
  time_eliminated: number;
  players_eliminated: number;
  units: Array<{ character_id: string; tier: number; itemNames?: string[] }>;
  traits: Array<{ name: string; num_units: number; style: number }>;
};

type TftRawMatch = {
  metadata: { match_id: string };
  info: {
    queue_id: number;
    tft_set_number: number;
    game_length: number;
    game_datetime: number;
    participants: TftRawParticipant[];
  };
};

const TFT_RANKED_QUEUE_ID = 1100;
// Riot's max page size; comfortably covers a whole set's worth of ranked games.
const TFT_MATCH_ID_WINDOW = 200;
// The TFT key's rate limit (100 requests / 2 min) is shared by every tracked
// player's refresh, so uncached match details are pulled a couple at a time
// and the rest fill in on later refreshes (they're cached forever once fetched).
const MAX_UNCACHED_MATCH_FETCHES = 8;

function toLobbyPlayer(p: TftRawParticipant, assets: TftAssets): TftLobbyPlayer {
  const units = p.units.map((u) => {
    const champion = assets.champions[u.character_id];
    return {
      characterId: u.character_id,
      name: champion?.name ?? u.character_id,
      tier: u.tier,
      cost: champion?.cost ?? 0,
      icon: champion?.icon ?? null,
      items: (u.itemNames ?? []).map((name) => ({
        name,
        displayName: assets.items[name]?.name ?? name,
        icon: assets.items[name]?.icon ?? null,
      })),
    };
  });

  return {
    puuid: p.puuid,
    gameName: p.riotIdGameName ?? "",
    tagLine: p.riotIdTagline ?? "",
    avatar: (p.companion?.content_ID && assets.companions[p.companion.content_ID]) || null,
    placement: p.placement,
    level: p.level,
    lastRound: p.last_round,
    timeEliminated: p.time_eliminated,
    playersEliminated: p.players_eliminated,
    // Same figure MetaTFT shows next to the coin: each unit's shop cost scaled by its star copies.
    boardValue: units.reduce((sum, u) => sum + u.cost * 3 ** (u.tier - 1), 0),
    traits: p.traits
      .filter((t) => t.style > 0)
      .sort((a, b) => b.style - a.style || b.num_units - a.num_units)
      .map((t) => ({
        name: t.name,
        displayName: assets.traits[t.name]?.name ?? t.name,
        numUnits: t.num_units,
        style: t.style,
        icon: assets.traits[t.name]?.icon ?? null,
      })),
    units,
  };
}

// Compact per-match record kept alongside the full match blob: just enough to
// compute stats over every ranked game without loading the (large) lobby
// details of each one. Set/queue are filtered at read time.
type TftMatchMeta = { q: number; s: number; pl: Record<string, number> };

function toMatchMeta(m: TftRawMatch): TftMatchMeta {
  const pl: Record<string, number> = {};
  for (const p of m.info.participants) pl[p.puuid] = p.placement;
  return { q: m.info.queue_id, s: m.info.tft_set_number, pl };
}

export type TftRankedIndex = {
  // Current-set ranked match ids, newest first.
  rankedIds: string[];
  placements: number[];
  // True while some recent matches haven't been indexed yet (cache warming up).
  incomplete: boolean;
};

export async function getTftRankedIndex(
  puuid: string,
  platform: string
): Promise<TftRankedIndex> {
  const region = platformToRegion(platform);
  const key = tftApiKey();
  const ids = (await riotFetch(
    `https://${region}.api.riotgames.com/tft/match/v1/matches/by-puuid/${puuid}/ids?count=${TFT_MATCH_ID_WINDOW}`,
    key
  )) as string[];

  const [metas, assets] = await Promise.all([
    getCachedMatches(ids, "tft-meta") as Promise<Record<string, TftMatchMeta>>,
    getTftAssets(),
  ]);

  const newMetas: Record<string, TftMatchMeta> = {};

  // Matches cached before the index existed: derive their meta from the full
  // blob instead of re-fetching from Riot.
  const unindexed = ids.filter((id) => !(id in metas));
  for (let i = 0; i < unindexed.length; i += 20) {
    const chunk = unindexed.slice(i, i + 20);
    const full = await getCachedMatches(chunk, "tft-match");
    for (const [id, raw] of Object.entries(full)) {
      newMetas[id] = toMatchMeta(raw as TftRawMatch);
    }
  }

  // Ids come newest first, so once a match from an older set shows up nothing
  // after it can belong to the current one and there's no point indexing it.
  const allMetas = { ...metas, ...newMetas };
  const oldSetAt = ids.findIndex((id) => (allMetas[id]?.s ?? Infinity) < assets.currentSet);
  const relevantIds = oldSetAt === -1 ? ids : ids.slice(0, oldSetAt);
  const toFetch = relevantIds
    .filter((id) => !(id in allMetas))
    .slice(0, MAX_UNCACHED_MATCH_FETCHES);
  const fetched = await Promise.all(
    toFetch.map((id) =>
      riotFetch(`https://${region}.api.riotgames.com/tft/match/v1/matches/${id}`, key)
    )
  );
  const freshFull: Record<string, unknown> = {};
  toFetch.forEach((id, i) => {
    freshFull[id] = fetched[i];
    newMetas[id] = toMatchMeta(fetched[i] as TftRawMatch);
  });
  await Promise.all([
    cacheMatches(freshFull, "tft-match", RAW_MATCH_BLOB_TTL_SECONDS),
    cacheMatches(newMetas, "tft-meta"),
  ]);

  // Stop at the first match that's still unindexed: per-match LP attribution
  // assumes the list holds every ranked game in order, with no gaps.
  const rankedIds: string[] = [];
  const placements: number[] = [];
  let incomplete = false;
  for (const id of ids) {
    const meta = metas[id] ?? newMetas[id];
    if (!meta) {
      incomplete = true;
      break;
    }
    if (meta.s < assets.currentSet) break;
    const placement = meta.pl[puuid];
    if (meta.q === TFT_RANKED_QUEUE_ID && meta.s === assets.currentSet && placement != null) {
      rankedIds.push(id);
      placements.push(placement);
    }
  }
  return { rankedIds, placements, incomplete };
}

export async function getTftMatchDetails(
  puuid: string,
  platform: string,
  matchIds: string[]
): Promise<Array<Omit<TftMatch, "lpChange">>> {
  const region = platformToRegion(platform);
  const key = tftApiKey();
  const [cached, assets] = await Promise.all([
    getCachedMatches(matchIds, "tft-match"),
    getTftAssets(),
  ]);

  // matchIds only ever come from this set's rankedIds (see
  // getTftRankedIndex), so a cache miss here means the raw blob's TTL
  // expired, not that the match is stale — refetch it like the LoL path does.
  const missingIds = matchIds.filter((id) => !(id in cached));
  if (missingIds.length > 0) {
    const fetched = await Promise.all(
      missingIds.map((id) =>
        riotFetch(`https://${region}.api.riotgames.com/tft/match/v1/matches/${id}`, key)
      )
    );
    const freshById: Record<string, unknown> = {};
    missingIds.forEach((id, i) => {
      freshById[id] = fetched[i];
      cached[id] = fetched[i];
    });
    await cacheMatches(freshById, "tft-match", RAW_MATCH_BLOB_TTL_SECONDS);
  }

  return matchIds.flatMap((id) => {
    const m = cached[id] as TftRawMatch | undefined;
    if (!m) return [];
    const participants = m.info.participants
      .map((p) => toLobbyPlayer(p, assets))
      .sort((a, b) => a.placement - b.placement);
    const tracked = participants.find((p) => p.puuid === puuid);
    if (!tracked) return [];
    return [
      {
        matchId: m.metadata.match_id,
        placement: tracked.placement,
        level: tracked.level,
        lastRound: tracked.lastRound,
        gameLengthSeconds: Math.round(m.info.game_length),
        gameDatetime: m.info.game_datetime,
        participants,
      },
    ];
  });
}
