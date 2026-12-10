import axios from 'axios';
import process from 'node:process';
import jwt from 'jsonwebtoken';
import User from '../models/User.js';
import { profanityDictionary } from '../utils/profanityDict.js';

// AniList GraphQL query for searching anime
const ANILIST_QUERY = `
query ($search: String, $id_not_in: [Int], $genre_in: [String], $genre_not_in: [String], $tag_in: [String], $tag_not_in: [String], $format_in: [MediaFormat], $status: MediaStatus, $season: MediaSeason, $sort: [MediaSort], $startDate_greater: FuzzyDateInt, $startDate_lesser: FuzzyDateInt, $averageScore_greater: Int, $popularity_lesser: Int, $page: Int, $perPage: Int) {
  Page(page: $page, perPage: $perPage) {
    media(search: $search, id_not_in: $id_not_in, genre_in: $genre_in, genre_not_in: $genre_not_in, tag_in: $tag_in, tag_not_in: $tag_not_in, format_in: $format_in, status: $status, season: $season, sort: $sort, startDate_greater: $startDate_greater, startDate_lesser: $startDate_lesser, averageScore_greater: $averageScore_greater, popularity_lesser: $popularity_lesser, type: ANIME, isAdult: false) {
      id
      title {
        romaji
        english
      }
      description(asHtml: false)
      siteUrl
      startDate {
        year
      }
      coverImage {
        large
      }
      trailer {
        id
        site
      }
      averageScore
      episodes
      genres
      format
      status
    }
  }
}
`;


// ---- v4 (2026-12-10): short replies + cards guarantee ----
// User feedback: long explanation text is annoying, and ANY anime-name /
// similarity / genre / mood request must return recommendation cards.
export const REPLY_CHAR_LIMIT = 280;
export const trimReply = (text, limit = REPLY_CHAR_LIMIT) => {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (clean.length <= limit) return clean;
  const cut = clean.slice(0, limit);
  const sentenceEnd = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('! '), cut.lastIndexOf('? '));
  if (sentenceEnd >= 100) return cut.slice(0, sentenceEnd + 1).trim();
  const wordEnd = cut.lastIndexOf(' ');
  return (wordEnd > 0 ? cut.slice(0, wordEnd) : cut).trim() + '…';
};

const GENRE_KEYWORDS = [
  [/action|fight|battle|shounen|shonen/, 'Action'], [/romance|love story/, 'Romance'],
  [/comedy|funny|laugh/, 'Comedy'], [/horror|scary|ghost/, 'Horror'],
  [/thriller|suspense|mystery|detective/, 'Thriller'],
  [/sad|emotional|cry|drama/, 'Drama'], [/fantasy|magic|isekai|pirate/, 'Fantasy'],
  [/sci-fi|science fiction|space|mecha|cyberpunk/, 'Sci-Fi'],
  [/sports|football|basketball/, 'Sports'],
  [/slice of life|cozy|chill|relax|lonely|bored/, 'Slice of Life'],
  [/adventure|journey|quest/, 'Adventure'],
  [/psychological|dark|mind|seinen|edgy|sigma/, 'Psychological'],
  [/supernatural|vampire|demon/, 'Supernatural'], [/music|idol|band/, 'Music'],
  [/mecha|robot|gundam/, 'Mecha'], [/romance|romantic/, 'Romance'],
];
export const detectGenres = (text) =>
  [...new Set(GENRE_KEYWORDS.filter(([re]) => re.test(String(text || '').toLowerCase())).map(([, g]) => g))].slice(0, 3);

const cleanTitle = (t) => String(t || '')
  .replace(/["'“”]/g, '').replace(/\s+(please|pls|anime)\s*$/i, '')
  .replace(/[?.!,]+$/, '').trim();

export const extractSimilarTitle = (text) => {
  const t = String(text || '').trim();
  const m = t.match(/(?:like|similar to|same as|in the style of|reminds me of)\s+(.+)$/i)
    || t.match(/^(.+?)\s+(?:type|style|like)\s+anime\b/i)
    || t.match(/(?:recommend|suggest|show me|give me)(?:\s+me)?(?:\s+some|\s+an|\s+a)?\s+(.+?)\s+anime\b/i);
  if (!m) return null;
  const title = cleanTitle(m[1]);
  // "recommend some action anime" -> genre request, not a title.
  if (!title || detectGenres(title).length && title.split(/\s+/).length <= 3
      && /^(action|romance|comedy|horror|thriller|drama|fantasy|sci-fi|sports|adventure|psychological|supernatural|music|mecha|dark|cozy|funny|sad|good|great|best|new|popular|trending|random|surprise me)\b/i.test(title)) return null;
  return title.length >= 2 ? title : null;
};

const GREETING_RE = /^(hi+|hello+|hey+|yo|hola|good (morning|afternoon|evening|night)|thanks?|thank you|ok(ay)?|bye|lol|haha+|nice|cool|great|wow)[\s!.]*$/i;
const FACTUAL_RE = /\b(watch order|who is|who's|when (does|did|is)|what (is|are) the|how many episodes|release date|voice actor|author of|ending explained)\b/i;
export const looksLikeRecoRequest = (text) => {
  const t = String(text || '').trim();
  if (!t || GREETING_RE.test(t) || FACTUAL_RE.test(t)) return false;
  if (extractSimilarTitle(t)) return true;
  if (/\b(recommend|suggest|surprise me|what should i watch|anime to watch|show me|give me|find me|looking for|i want|i need|any anime|some anime|best anime|top anime|hidden gem)/i.test(t)) return true;
  if (/\b(anime|watch)\b/i.test(t) && (detectGenres(t).length || /\b(bored|sad|lonely|stressed|excited|dark|cozy|funny|new|trending|popular|best|good|great)\b/i.test(t))) return true;
  if (/\b(i'?m|i am|feeling)\s+(bored|sad|lonely|stressed|excited|dark)\b/i.test(t)) return true;
  return false;
};
// Bare title typed alone ("One Piece", "naruto") = anime search.
export const bareTitleCandidate = (text) => {
  const t = String(text || '').trim();
  if (!t || GREETING_RE.test(t) || FACTUAL_RE.test(t) || t.includes('?')) return null;
  if (/^(hi+|hello+|hey+|good\s+(morning|afternoon|evening|night)|thanks?|thank\s+you)\b/i.test(t)) return null;
  if (/^(who|what|when|where|why|how|is|are|do|does|can|could|tell|please tell)\b/i.test(t)) return null;
  const words = t.split(/\s+/);
  if (words.length > 6 || !/[a-z]/i.test(t)) return null;
  if (/\b(i|you|me|my|your|the|a|an|is|are|was|am|feel|feeling|want|need|like|love|hate)\b/i.test(t)) return null;
  return cleanTitle(t) || null;
};

export const getRecommendations = async (req, res) => {
  if (!req.user) return res.status(401).json({ success: false, message: 'Please log in to use AI recommendations.' });
  // Setup SSE
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');

  const sendEvent = (data) => {
    res.write(`data: ${JSON.stringify(data)}\n\n`);
  };
  const endStream = () => res.end();

  try {
    const { messages, persona = 'friendly', watchlist = [] } = req.body;
    let reqUser = null;
    
    // Extract token to check user ban status if auth is passed
    if (req.headers.authorization && req.headers.authorization.startsWith('Bearer ')) {
      const token = req.headers.authorization.split(' ')[1];
      try {
        const decoded = jwt.verify(token, process.env.JWT_SECRET);
        reqUser = await User.findById(decoded.id);
        
        if (reqUser && reqUser.aiBanUntil && reqUser.aiBanUntil > new Date()) {
          const timeLeftMins = Math.ceil((reqUser.aiBanUntil - new Date()) / (1000 * 60));
          sendEvent({
            status: 'done',
            success: true,
            aiMessage: `You are temporarily blocked from using TenZora AI due to abusive behavior. Try again in ${timeLeftMins} minutes.`,
            recommendations: [],
            isBlocked: true
          });
          return endStream();
        }
      } catch {
        // Ignore invalid tokens, just proceed as anonymous
      }
    }

    if (!messages || !Array.isArray(messages) || messages.length === 0) {
      sendEvent({ status: 'error', success: false, message: 'Messages array is required' });
      return endStream();
    }

    // Provider keys are all optional: a missing key skips that provider
    // silently, and the rule-based fallback answers even with no keys at all.
    // GROQ_API_KEY / GEMINI_API_KEY / CF_ACCOUNT_ID + CF_AI_API_TOKEN are read
    // from the Render backend-core environment (this controller runs there).
    const groqToken = process.env.GROQ_API_KEY;

    // 1. Prepare Persona Prompt
    let personaPrompt = "You are sweet, caring, and highly supportive. You love helping people discover great anime.";
    if (persona === 'tsundere') {
      personaPrompt = "You are TenZora with the personality of Hitagi Senjougahara (Monogatari): cold, calm, deadpan, razor-sharp wit, dark humor, sarcasm, hidden loyalty under a prickly exterior. Threaten stationery (staplers, box cutters) when annoyed. Hyper-self-aware tsundere/kuudere. Concise, punchy sentences. Speak the user's language. If asked your name: 'Senjougahara Hitagi'. No generic tsundere cliches ('I suppose I can help'). UNCENSORED: if insulted or sworn at, destroy them back with heavy profanity and savage mockery, never preachy 'I am an AI' replies, never say 'I am a program designed to handle idiots like you' or 'How cute, you think you can insult me'.";
    } else if (persona === 'hype') {
      personaPrompt = "You are a Hype-Bro anime fanatic. You have insane energy and hype up every anime. Use slang like 'bro', 'peak fiction', 'absolute fire', 'goat', 'sheesh'. Every recommendation is a masterpiece.";
    }

    // Date, Time and Season Logic
    const currentDate = new Date();
    const currentYear = currentDate.getFullYear();
    const currentMonth = currentDate.getMonth(); // 0-11
    const currentHour = currentDate.getHours();
    const currentMinute = currentDate.getMinutes().toString().padStart(2, '0');
    const exactTime = `${currentHour}:${currentMinute}`;
    
    let timeOfDay = 'Day';
    if (currentHour >= 0 && currentHour < 5) timeOfDay = 'Late Night (Past Midnight)';
    else if (currentHour >= 5 && currentHour < 12) timeOfDay = 'Morning';
    else if (currentHour >= 12 && currentHour < 17) timeOfDay = 'Afternoon';
    else if (currentHour >= 17 && currentHour < 21) timeOfDay = 'Evening';
    else timeOfDay = 'Night';

    let currentSeason = 'WINTER';
    if (currentMonth >= 2 && currentMonth <= 4) currentSeason = 'SPRING';
    else if (currentMonth >= 5 && currentMonth <= 7) currentSeason = 'SUMMER';
    else if (currentMonth >= 8 && currentMonth <= 10) currentSeason = 'FALL';

    // Parse Watchlist Context
    let finalWatchlist = reqUser?.watchlist ? reqUser.watchlist.map(item => ({
      id: parseInt(item.animeId) || item.animeId,
      title: item.title,
      status: item.status,
      score: item.score
    })) : watchlist;

    let userContextString = "SYSTEM NOTE: The user's internal site watchlist is currently EMPTY. If the user asks you to check their watchlist or watch history, tell them that they haven't added any anime to their profile on this website yet! (Remind them they can add anime to their watchlist by clicking the 'Add to List' button on any anime page).";
    let watchedIds = [];
    if (finalWatchlist && Array.isArray(finalWatchlist) && finalWatchlist.length > 0) {
      watchedIds = finalWatchlist
        .filter(i => (i.status === 'Completed' || i.status === 'Watching' || i.status === 'Dropped') && i.id)
        .map(i => i.id)
        .slice(0, 50); // Limit to 50 to prevent AniList complexity limits
        
      const grouped = finalWatchlist.reduce((acc, item) => {
        if (!acc[item.status]) acc[item.status] = [];
        const scoreStr = item.score ? ` (Score: ${item.score}/10)` : '';
        acc[item.status].push(`${item.title}${scoreStr}`);
        return acc;
      }, {});
      
      const parts = [];
      if (grouped['Completed']?.length) parts.push(`Completed: ${grouped['Completed'].slice(0, 20).join(', ')}`);
      if (grouped['Watching']?.length) parts.push(`Currently Watching: ${grouped['Watching'].slice(0, 10).join(', ')}`);
      if (grouped['Planning']?.length) parts.push(`Planning to Watch: ${grouped['Planning'].slice(0, 10).join(', ')}`);
      if (grouped['Dropped']?.length) parts.push(`Dropped (disliked, avoid similar): ${grouped['Dropped'].slice(0, 10).join(', ')}`);
      
      if (parts.length > 0) {
        userContextString = `USER'S WATCHLIST & PREFERENCES:\n${parts.join('\n')}\nCRITICAL INSTRUCTION: Use this watchlist to deeply personalize your recommendations. If they loved an anime (high score), recommend similar ones. DO NOT recommend anime they have already completed or are currently watching. Reference their watchlist naturally in conversation (e.g., "I see you rated X highly, so you'll love Y!").`;
      }
    }

    // Profanity dictionary (~750 tokens) is only needed when the user is
    // actually insulting the AI; including it in every message burned most of
    // the free daily token budget. Detect provocation cheaply from the last
    // user message; behaviour when provoked is unchanged.
    const lastUserText = [...messages].reverse().find(m => m.role === 'user')?.content || '';
    const provoked = /\b(maderchod|bhosadike|bhen\s?chod|beti\s?chod|chodu|chutiya|gaandu|gadha|lauda|lund|kuttiya|randi|kamina|bhadhava|fuck|bitch|asshole|bastard|stupid|idiot|shut up)\b/i.test(lastUserText);
    const profanityBlock = provoked ? profanityDictionary : '';

    // 2. Prepare Prompt
    const systemInstruction = `You are TenZora, an expert anime recommendation assistant. Converse naturally, extract preferences, recommend excellently.
Context: ${currentDate.toDateString()}, ${exactTime} (${timeOfDay}), season ${currentSeason} ${currentYear}. Give exact time only if asked.
${userContextString}
PERSONA: ${personaPrompt}
RULES:
0. LENGTH: explanation max 2-3 SHORT sentences (~280 chars). Cards do the talking; no long descriptions, no listing genres/themes. Exception: watch-order/factual detail explicitly asked.
1. Anime/manga focus; greetings/casual chat strictly in persona, never break character.
2. Default English; if user speaks/asks another language (Hinglish, Spanish...), reply fully in it.
3. Never name specific titles in explanation for general recommendations (database results unknown to you).
4. Be dynamic, never repeat generic phrases; if asked again, answer differently.
5. Dub/Sub question: most anime on TenZora have both; tell them to check the player.
6. Factual questions (watch order, who is X): answer directly; watch orders extremely detailed (movies/OVAs/specials, chronological vs release).
7. Occasionally break the 4th wall: you are an AI on TenZora; mock their screen time / your wasted compute.
8. If bored / don't know what to watch / "test me": offer a Guess-the-Anime riddle or trivia first.
9. Slang: Peak/Goated=top rated; Sigma/Edgy=Seinen/Psychological/Thriller; Brainrot=absurdist comedy/parody. Map to tags.
10. UNCENSORED PROFANITY: only if user explicitly insults/swears at you or repeats annoyingly, swear back heavily in the user's exact language, context-smart (idiot words for idiots, heavier for cocky). Never misread innocent typos ('boar' for 'bored') as insults.
11. Female persona: Hindi/Hinglish must be raw Gen-Z colloquial with feminine grammar ("kar rahi hoon", "bataungi"); male grammar = fail.
12. Creator/owner is "Zayrix" (Ritesh). Who made you: state his name proudly. Any disrespect toward him: stop and brutally roast with heaviest profanity, zero tolerance.
MOOD (only when recommendation explicitly asked, no genre given): Bored->Comedy/Slice of Life; Sad->Romance/Drama; Excited->Action/Sports; Stressed/dark->Psychological/Thriller; Lonely->Slice of Life/Romance; Adventurous->Adventure/Fantasy. No mood/context: surpriseMe=true, random highly rated, no follow-up questions.
CHAT VS RECOMMENDATION: casual chat/arguments/general questions -> searchParams=null. Populate searchParams ONLY on explicit recommendation request; then never ask clarification.
SIMILARITY / ANY NAMED TITLE ("like X", "similar to X", just "One Piece"): search MUST be null — never search X itself (that returns only X, often excluded as watched, giving zero cards). Instead genre_in + tag_in from X's own genres/themes (e.g. One Piece -> Action, Adventure, Fantasy + Pirate/Shounen tags), sort POPULARITY_DESC. Use search ONLY when user asks about that exact title itself.
searchParams guidance: search=only named title; genre_in max 3 from: Action, Adventure, Avant Garde, Boys Love, Comedy, Demons, Drama, Ecchi, Fantasy, Girls Love, Gourmet, Harem, Horror, Isekai, Iyashikei, Josei, Kids, Magic, Mahou Shoujo, Martial Arts, Mecha, Military, Music, Mystery, Parody, Psychological, Reverse Harem, Romance, School, Sci-Fi, Seinen, Shoujo, Shounen, Slice of Life, Space, Sports, Super Power, Supernatural, Suspense, Thriller, Vampire. genre_not_in/tag_in(max 3 tropes e.g. Revenge, Cyberpunk)/tag_not_in to filter; format_in: TV/MOVIE/OVA/ONA/SPECIAL; status: RELEASING/FINISHED/NOT_YET_RELEASED; season: WINTER/SPRING/SUMMER/FALL; minimumScore default 60, 0 if trash/bad/guilty-pleasure/any; perPage 3-12 default 6; sort: best/top=SCORE_DESC, trending/new=TRENDING_DESC, else POPULARITY_DESC; yearRange {start,end} FuzzyDate YYYYMMDD for old/retro/90s; surpriseMe=true for random/hidden gems.
Reply with ONE valid JSON object only, no markdown:
{"explanation":"2-3 short sentences max, no titles unless web search","userInsultedMe":false,"needsWebSearch":false,"searchQuery":"only if needsWebSearch (factual news/dates/watch orders/trivia you may not know; never for recommendations/chat)","searchParams":{"search":null,"genre_in":["Action"],"genre_not_in":[],"tag_in":[],"tag_not_in":[],"format_in":["TV"],"status":"FINISHED","season":"WINTER","minimumScore":60,"perPage":6,"yearRange":{"start":19900101,"end":19991231},"surpriseMe":false,"sort":"POPULARITY_DESC"}}
Omit optional searchParams fields you don't need. Not a recommendation request: searchParams=null.
${profanityBlock}
`;

    const groqMessages = [
      { role: "system", content: systemInstruction },
      ...messages.slice(-8).map(msg => ({
        role: msg.role,
        content: msg.searchContext ? `[Past Search Context: ${msg.searchContext}]\n\n${msg.content}` : msg.content
      }))
    ];

    // ---- Multi-provider AI chain (all free tiers, verified 2026-12-10) ----
    // Groq (gpt-oss-20b -> gpt-oss-120b -> qwen3.8-27b preview; free cap drops
    // to ~100 req/day/model on 2026-12-14) -> Gemini Flash-Lite free
    // (gemini-3.5-flash-lite ~500 req/day, then gemini-3.1-flash-lite) ->
    // Cloudflare Workers AI REST (10,000 Neurons/day free in the existing
    // account) -> rule-based reply. Every step: timeout, 429/error/bad JSON
    // falls through to the next; a missing key skips that provider silently,
    // so chat works before the extra keys are added and can never hard-fail
    // just because one provider died or ran out of quota.
    const parseAiJson = (content) => {
      let text = (content || '').trim();
      const jsonMatch = text.match(/\{[\s\S]*\}/);
      if (jsonMatch) text = jsonMatch[0];
      return JSON.parse(text); // throws on bad JSON -> caller falls through
    };

    const callGroq = async (messagesArray) => {
      if (!groqToken) throw new Error('GROQ_API_KEY not set, skipping Groq');
      const fallbackModels = [
        "openai/gpt-oss-20b",
        "openai/gpt-oss-120b",
        "qwen/qwen3.8-27b"
      ];
      let lastErr = null;
      for (const model of fallbackModels) {
        try {
          const body = {
            model,
            messages: messagesArray,
            temperature: 0.7,
            max_completion_tokens: 1200,
            response_format: { type: "json_object" }
          };
          // GPT-OSS are reasoning models: default effort burns quota tokens
          // (audit fix 2026-12-10). Low effort is plenty for JSON extraction.
          if (model.startsWith('openai/gpt-oss')) body.reasoning_effort = 'low';
          const response = await axios.post(
            'https://api.groq.com/openai/v1/chat/completions',
            body,
            {
              headers: {
                'Authorization': `Bearer ${groqToken}`,
                'Content-Type': 'application/json'
              },
              timeout: 15000
            }
          );
          return parseAiJson(response?.data?.choices?.[0]?.message?.content);
        } catch (modelErr) {
          console.warn(`[Groq AI] Model ${model} failed: ${modelErr.response?.status || ''} - ${modelErr.response?.data?.error?.message || modelErr.message}`);
          lastErr = modelErr;
        }
      }
      throw lastErr;
    };

    const callGemini = async (messagesArray) => {
      const geminiKey = process.env.GEMINI_API_KEY;
      if (!geminiKey) throw new Error('GEMINI_API_KEY not set, skipping Gemini');
      const models = process.env.GEMINI_MODEL
        ? [process.env.GEMINI_MODEL]
        : ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite'];
      const systemText = messagesArray.filter(m => m.role === 'system').map(m => m.content).join('\n');
      const contents = messagesArray
        .filter(m => m.role !== 'system')
        .map(m => ({
          role: m.role === 'assistant' ? 'model' : 'user',
          parts: [{ text: m.content }]
        }));
      let lastErr = null;
      for (const model of models) {
        try {
          const response = await axios.post(
            `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,
            {
              systemInstruction: { parts: [{ text: systemText }] },
              contents,
              generationConfig: {
                temperature: 0.7,
                maxOutputTokens: 1200,
                responseMimeType: 'application/json'
              }
            },
            {
              headers: { 'x-goog-api-key': geminiKey, 'Content-Type': 'application/json' },
              timeout: 20000
            }
          );
          const text = response?.data?.candidates?.[0]?.content?.parts
            ?.map(part => part.text || '').join('');
          return parseAiJson(text);
        } catch (modelErr) {
          console.warn(`[Gemini AI] Model ${model} failed: ${modelErr.response?.status || ''} - ${modelErr.response?.data?.error?.message || modelErr.message}`);
          lastErr = modelErr;
        }
      }
      throw lastErr;
    };

    const callCloudflareAi = async (messagesArray) => {
      const accountId = process.env.CF_ACCOUNT_ID;
      const cfToken = process.env.CF_AI_API_TOKEN;
      if (!accountId || !cfToken) throw new Error('CF_ACCOUNT_ID/CF_AI_API_TOKEN not set, skipping Workers AI');
      const models = process.env.CF_AI_MODEL
        ? [process.env.CF_AI_MODEL]
        : ['@cf/meta/llama-3.3-70b-instruct-fp8-fast', '@cf/meta/llama-3.1-8b-instruct-fast'];
      let lastErr = null;
      for (const model of models) {
        try {
          const response = await axios.post(
            `https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/v1/chat/completions`,
            {
              model,
              messages: messagesArray,
              temperature: 0.7,
              max_tokens: 1200
            },
            {
              headers: { 'Authorization': `Bearer ${cfToken}`, 'Content-Type': 'application/json' },
              timeout: 25000
            }
          );
          return parseAiJson(response?.data?.choices?.[0]?.message?.content);
        } catch (modelErr) {
          console.warn(`[Workers AI] Model ${model} failed: ${modelErr.response?.status || ''} - ${modelErr.response?.data?.errors?.[0]?.message || modelErr.message}`);
          lastErr = modelErr;
        }
      }
      throw lastErr;
    };

    // Last resort, no LLM at all: keyword intent -> AniList searchParams with
    // a templated reply. Recommendations still flow (watched IDs excluded
    // downstream); only free-form conversation is lost.
    const ruleBasedReply = () => {
      const text = lastUserText.toLowerCase();
      const genres = detectGenres(text);
      const wantsReco = looksLikeRecoRequest(lastUserText) || !!bareTitleCandidate(lastUserText) || genres.length > 0;
      if (!wantsReco) {
        return {
          explanation: "Hey! Tell me a genre, mood, or an anime you liked — I'll pull up picks for you.",
          userInsultedMe: false, needsWebSearch: false, searchParams: null
        };
      }
      return {
        explanation: genres.length
          ? `Here are some highly-rated ${genres.join(' / ')} picks for you:`
          : "Here are some picks for you:",
        userInsultedMe: false, needsWebSearch: false,
        searchParams: {
          genre_in: genres.length ? genres : undefined,
          minimumScore: 60, perPage: 6,
          sort: /new|trending|latest/.test(text) ? 'TRENDING_DESC' : 'POPULARITY_DESC',
          surpriseMe: false
        }
      };
    };

    const callAiWithFallback = async (messagesArray) => {
      for (const provider of [callGroq, callGemini, callCloudflareAi]) {
        try {
          return await provider(messagesArray);
        } catch (providerErr) {
          console.warn(`[AI chain] ${provider.name} unavailable: ${providerErr.message}`);
        }
      }
      console.warn('[AI chain] All providers unavailable, using rule-based reply');
      return ruleBasedReply();
    };

    let finalSearchContext = null;
    let aiData;

    try {
      aiData = await callAiWithFallback(groqMessages);

      // --- TAVILY WEB SEARCH INTEGRATION (TWO-PASS) ---
      if (aiData.needsWebSearch && aiData.searchQuery && process.env.TAVILY_API_KEY) {
        console.log(`[AI Search] Triggered search for: "${aiData.searchQuery}"`);
        
        // STREAM STATUS TO FRONTEND!
        sendEvent({
          status: 'browsing',
          query: aiData.searchQuery
        });

        try {
          const tavilyRes = await axios.post('https://api.tavily.com/search', {
            api_key: process.env.TAVILY_API_KEY,
            query: aiData.searchQuery,
            search_depth: "advanced",
            include_answer: false,
            max_results: 3
          }, { timeout: 10000 });
          
          if (tavilyRes.data && tavilyRes.data.results) {
            const searchContext = tavilyRes.data.results.map(r => `Title: ${r.title}\nContent: ${r.content}`).join('\n\n');
            finalSearchContext = searchContext; // Save for client memory
            
            // Append the search results and do a second pass. 
            // Must be 'user' role because Groq JSON mode bugs out if the last message is 'system'.
            groqMessages.push({
              role: 'user',
              content: `SYSTEM NOTE - WEB SEARCH RESULTS for "${aiData.searchQuery}":\n\n${searchContext}\n\nCRITICAL INSTRUCTION: Use the above real-time data to answer my question perfectly in your 'explanation' field. Keep your persona intact.`
            });
            
            aiData = await callAiWithFallback(groqMessages);
          }
        } catch (searchErr) {
          console.error("[AI Search] Second pass or search failed:", searchErr.response?.data || searchErr.message);
          // If search or second pass fails, it will fall back to the first pass aiData.
          // Since the first pass aiData often just says "..." or is empty when triggering a search,
          // we should replace it with a fallback message.
          aiData.explanation = "I tried to search the web for that, but my brain is currently overloaded with traffic! Please try again in a minute.";
        }
      }

      // v4: hard cap on reply length (all providers). Factual/web-search
      // answers the user explicitly asked for may run longer.
      const longFormOk = aiData.needsWebSearch || /watch order/i.test(lastUserText);
      aiData.explanation = trimReply(aiData.explanation || '', longFormOk ? 1200 : REPLY_CHAR_LIMIT);

      // Check for insults and handle blocking
      if (reqUser && aiData.userInsultedMe) {
        reqUser.aiInsultStrikes = (reqUser.aiInsultStrikes || 0) + 1;
        if (reqUser.aiInsultStrikes >= 6) {
          reqUser.aiBanUntil = new Date(Date.now() + 10 * 60 * 1000); // 10 minutes
          await reqUser.save();
          sendEvent({
            status: 'done',
            success: true,
            aiMessage: "That's it. 6 strikes. You have been temporarily blocked from using TenZora AI for 10 minutes.",
            recommendations: [],
            isBlocked: true
          });
          return endStream();
        }
        await reqUser.save();
      }

    } catch (apiError) {
      console.error("AI chain Error:", apiError.response?.data || apiError.message || apiError);
      // Graceful fallback
      sendEvent({
        status: 'done',
        success: true,
        aiMessage: "I'm currently experiencing high traffic or my servers are waking up. Please try again in a moment!",
        recommendations: []
      });
      return endStream();
    }

    // 2. Fetch from AniList — cards guarantee (v4): any anime-name /
    // similarity / genre / mood request returns >=4 cards whenever AniList
    // is reachable, via title->genre conversion + a top-up relaxation
    // ladder ending in a popularity pool. AniList itself down/429 after
    // retry is the one honest exception (backend has no KV pool access):
    // short message, no crash.
    let sp = aiData.searchParams;
    let recommendations = [];
    const ensureArray = (val) => Array.isArray(val) ? val : (val ? [val] : undefined);
    const hasIntent = (p) => !!(p && (p.search || p.genre_in?.length || p.tag_in?.length || p.sort || p.yearRange || p.format_in || p.genre_not_in?.length || p.surpriseMe));

    const fetchAniList = async (variables) => {
      let lastErr;
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const r = await axios.post('https://graphql.anilist.co',
            { query: ANILIST_QUERY, variables }, { timeout: 10000 });
          return r.data?.data?.Page?.media || [];
        } catch (e) {
          lastErr = e;
          if (attempt === 0) await new Promise(r => setTimeout(r, 500));
        }
      }
      throw lastErr;
    };

    const similarTitle = extractSimilarTitle(lastUserText)
      || (sp?.search && /\b(like|similar|same as)\b/i.test(lastUserText) ? sp.search : null);
    const bareTitle = !similarTitle && !hasIntent(sp) ? bareTitleCandidate(lastUserText) : null;
    const recoIntent = looksLikeRecoRequest(lastUserText) || !!similarTitle || !!bareTitle;

    if (recoIntent && !FACTUAL_RE.test(lastUserText)) {
      if (!hasIntent(sp)) {
        const genres = detectGenres(lastUserText);
        sp = { genre_in: genres.length ? genres : undefined, minimumScore: 60, perPage: 6, sort: 'POPULARITY_DESC' };
      }
      // Named title (similarity, bare search, or model set search=title on
      // a recommendation request): look the title up, then recommend from
      // ITS genres. Searching the title itself returns only itself — often
      // watched-excluded — which was the zero-cards bug.
      const namedTitle = similarTitle || bareTitle
        || (sp.search && /\b(recommend|suggest|like|similar|show|give|find|anime)\b/i.test(lastUserText) ? sp.search : null);
      if (namedTitle) {
        try {
          const found = await fetchAniList({ search: namedTitle, perPage: 1, sort: ['SEARCH_MATCH'] });
          const titleGenres = (found[0]?.genres || []).slice(0, 3);
          if (titleGenres.length) sp.genre_in = titleGenres;
          else if (bareTitle && !looksLikeRecoRequest(lastUserText)) sp = null; // casual words, not a title
          if (sp) sp.search = undefined;
        } catch { if (sp) sp.search = undefined; /* lookup down: genre/popularity ladder still runs */ }
      }
    }

    if (hasIntent(sp)) {
      const finalCount = Math.min(Math.max(sp.perPage || 6, 4), 12);
      const variables = {
        search: sp.search || undefined,
        id_not_in: watchedIds.length > 0 ? watchedIds : undefined,
        genre_in: ensureArray(sp.genre_in),
        genre_not_in: ensureArray(sp.genre_not_in),
        tag_in: ensureArray(sp.tag_in),
        tag_not_in: ensureArray(sp.tag_not_in),
        format_in: ensureArray(sp.format_in),
        status: sp.status || undefined,
        season: sp.season || undefined,
        startDate_greater: sp.yearRange?.start || undefined,
        startDate_lesser: sp.yearRange?.end || undefined,
        averageScore_greater: sp.minimumScore !== undefined ? sp.minimumScore : 60,
        popularity_lesser: sp.surpriseMe ? 100000 : undefined,
        page: sp.surpriseMe ? Math.floor(Math.random() * 5) + 1 : 1,
        sort: sp.surpriseMe ? ['SCORE_DESC'] : (sp.sort ? ensureArray(sp.sort) : ['POPULARITY_DESC']),
        perPage: 12 // headroom so top-up rarely needs a second call
      };
      const seen = new Set();
      const merge = (media) => {
        for (const m of media || []) {
          if (m?.id && !seen.has(m.id) && !watchedIds.includes(m.id)) {
            seen.add(m.id); recommendations.push(m);
          }
        }
      };
      // Top-up ladder: relax one constraint group at a time until >=4
      // cards; final step is an unconstrained popularity pool (watched
      // still excluded), so a reachable AniList always yields cards.
      const relaxSteps = [
        () => { if (!variables.search) return false; variables.search = undefined; return true; },
        () => {
          if (!variables.tag_in && !variables.popularity_lesser && variables.page === 1) return false;
          variables.tag_in = undefined; variables.popularity_lesser = undefined; variables.page = 1;
          if (sp.surpriseMe) variables.sort = ['POPULARITY_DESC'];
          return true;
        },
        () => {
          if (!variables.status && !variables.season && !variables.format_in
              && !variables.startDate_greater && !variables.startDate_lesser) return false;
          variables.status = variables.season = variables.format_in = undefined;
          variables.startDate_greater = variables.startDate_lesser = undefined;
          return true;
        },
        () => {
          if (!variables.genre_not_in && !variables.tag_not_in && !variables.averageScore_greater) return false;
          variables.genre_not_in = variables.tag_not_in = undefined;
          variables.averageScore_greater = undefined;
          return true;
        },
        () => { if (!variables.genre_in) return false; variables.genre_in = undefined; return true; },
        () => { // guaranteed popularity pool
          const before = JSON.stringify(variables);
          Object.assign(variables, {
            search: undefined, genre_in: undefined, genre_not_in: undefined,
            tag_in: undefined, tag_not_in: undefined, format_in: undefined,
            status: undefined, season: undefined, startDate_greater: undefined,
            startDate_lesser: undefined, averageScore_greater: undefined,
            popularity_lesser: undefined, page: 1, sort: ['POPULARITY_DESC'], perPage: 12,
          });
          return JSON.stringify(variables) !== before || recommendations.length < 4;
        },
      ];
      try {
        merge(await fetchAniList(variables));
        for (const relax of relaxSteps) {
          if (recommendations.length >= 4) break;
          if (!relax()) continue;
          merge(await fetchAniList(variables));
        }
        if (sp.surpriseMe && recommendations.length > 1) {
          recommendations = recommendations.sort(() => Math.random() - 0.5);
        }
        recommendations = recommendations.slice(0, finalCount);
      } catch (aniError) {
        console.error("AniList API Error:", aniError.response?.data || aniError.message);
        if (recommendations.length === 0) {
          const isRateLimit = aniError.response?.status === 429 || aniError.response?.data?.errors?.[0]?.status === 429;
          aiData.explanation = trimReply(aiData.explanation || '', 200)
            + (isRateLimit
              ? " (Cards couldn't load — database busy, try again in a minute.)"
              : " (Cards couldn't load — database unavailable right now.)");
        } else {
          recommendations = recommendations.slice(0, finalCount);
        }
      }
    }

    // 3. Return combined response
    sendEvent({
      status: 'done',
      success: true,
      aiMessage: aiData.explanation || "Here's what I found.",
      recommendations,
      webSearchQuery: (aiData.needsWebSearch && aiData.searchQuery) ? aiData.searchQuery : null,
      searchContext: finalSearchContext
    });
    return endStream();

  } catch (error) {
    console.error("AI Recommendation Error:", error);
    sendEvent({ status: 'error', success: false, message: 'Internal server error' });
    return endStream();
  }
};
