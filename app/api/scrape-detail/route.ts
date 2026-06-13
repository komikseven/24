import { NextRequest, NextResponse } from "next/server"
import { cached, TTL } from "@/lib/redis"

export const runtime = "nodejs"
export const revalidate = 0

const SITE_BASE = "https://komik7.my.id"

function decodeHtml(text: string): string {
  return (text || "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;/g, "'")
    .replace(/&#8217;/g, "'")
    .replace(/&#8211;/g, "-")
    .replace(/&nbsp;/g, " ")
}

async function scrapeDetail(slug: string) {
  const url = `${SITE_BASE}/manga/${slug}/`
  const res = await fetch(url, {
    headers: { "User-Agent": "Mozilla/5.0" },
    next: { revalidate: 3600 },
  })
  if (!res.ok) return {}
  const html = await res.text()

  // 1. Thumbnail — dari og:image (coba kedua urutan atribut, WP sering balik-balik)
  let thumbnail: string | undefined
  const ogImgMatch1 = html.match(/<meta[^>]+property="og:image"[^>]+content="([^"]+)"/)
  const ogImgMatch2 = html.match(/<meta[^>]+content="([^"]+)"[^>]+property="og:image"/)
  const rawThumb = (ogImgMatch1 || ogImgMatch2)?.[1]
  // Filter out site icon / favicon — bukan cover komik
  if (rawThumb && !rawThumb.includes('cropped-KOMIK7') && !rawThumb.includes('favicon')) {
    thumbnail = rawThumb
  }
  // Fallback: cari img pertama di dalam div.thumb / div.cover
  if (!thumbnail) {
    const thumbDivMatch = html.match(/<div[^>]*class="[^"]*(?:thumb|cover|series-thumb)[^"]*"[^>]*>[\s\S]*?<img[^>]+src="([^"]+)"/)
    if (thumbDivMatch) thumbnail = thumbDivMatch[1]
  }

  // 2. Type — coba semua pola yang mungkin ada di HTML komik7
  let mangaType: string | undefined

  // Pola 1: link filter spesifik → /manga/?order=title&type=Manhua (bukan [?&]type= karena match "manga" di deskripsi duluan)
  const typeP1 = html.match(/\/manga\/\?order=title&(?:amp;)?type=(Manga|Manhwa|Manhua)/i)
  if (typeP1) mangaType = typeP1[1]

  // Pola 1b: Status <i>...</i> — pola HTML komik7 yang terstruktur
  if (!mangaType) {
    const typeP1b = html.match(/Status\s*<i>(Ongoing|Completed|Hiatus)<\/i>/i)
    // ini untuk status, bukan type — skip tapi catat pola ada
  }

  // Pola 2: div itemprop="description" — sinopsis ada di sini, type bisa ada di sekitarnya
  if (!mangaType) {
    const descBlock = html.match(/<div[^>]*itemprop="description"[^>]*>([\s\S]*?)<\/div>/i)
    // hanya untuk referensi blok, type tetap dicari di pola lain
  }

  // Pola 3: tabel info — "Tipe" diikuti link/span berisi tipe
  if (!mangaType) {
    const typeP3 = html.match(/(?:Tipe|Type)[^<]*<\/[^>]+>[\s\S]{0,100}(Manga|Manhwa|Manhua)/i)
    if (typeP3) mangaType = typeP3[1]
  }

  // Pola 4: class atau id yang berisi "type" lalu diikuti teks
  if (!mangaType) {
    const typeP4 = html.match(/class="[^"]*(?:type|tipe)[^"]*"[^>]*>[\s\S]{0,50}(Manga|Manhwa|Manhua)/i)
    if (typeP4) mangaType = typeP4[1]
  }

  // Pola 5: meta property atau nama berisi type
  if (!mangaType) {
    const typeP5 = html.match(/(?:property|name)="[^"]*type[^"]*"[^>]+content="(Manga|Manhwa|Manhua)"/i)
    if (typeP5) mangaType = typeP5[1]
  }

  // Pola 6: cari Manhwa/Manhua di 8000 char pertama — Manhua/Manhwa dulu sebelum Manga agar tidak false positive
  if (!mangaType) {
    const htmlHead = html.slice(0, 8000)
    if (/\bManhua\b/i.test(htmlHead)) mangaType = "Manhua"
    else if (/\bManhwa\b/i.test(htmlHead)) mangaType = "Manhwa"
    else if (/\bManga\b/i.test(htmlHead)) mangaType = "Manga"
  }

  // Pola 6 (fallback paling reliable): WP Tags API — komik7 selalu tag tiap komik dengan Manhua/Manhwa/Manga
  if (!mangaType) {
    try {
      // Cari category ID dari slug, lalu ambil 1 post, lalu cek tag-nya
      const catRes = await fetch(
        `https://komik7.my.id/wp-json/wp/v2/categories?slug=${encodeURIComponent(slug)}&per_page=1&_fields=id`,
        { headers: { "User-Agent": "Mozilla/5.0" }, next: { revalidate: 3600 } }
      )
      if (catRes.ok) {
        const cats = await catRes.json() as Array<{ id: number }>
        if (cats.length > 0) {
          const catId = cats[0].id
          const postRes = await fetch(
            `https://komik7.my.id/wp-json/wp/v2/posts?categories=${catId}&per_page=1&_fields=tags`,
            { headers: { "User-Agent": "Mozilla/5.0" }, next: { revalidate: 3600 } }
          )
          if (postRes.ok) {
            const posts = await postRes.json() as Array<{ tags?: number[] }>
            if (posts.length > 0 && posts[0].tags?.length) {
              const tagIds = posts[0].tags.slice(0, 20).join(",")
              const tagRes = await fetch(
                `https://komik7.my.id/wp-json/wp/v2/tags?include=${tagIds}&per_page=20&_fields=name`,
                { headers: { "User-Agent": "Mozilla/5.0" }, next: { revalidate: 3600 } }
              )
              if (tagRes.ok) {
                const tags = await tagRes.json() as Array<{ name: string }>
                const names = tags.map(t => t.name)
                if (names.some(n => /manhua/i.test(n))) mangaType = "Manhua"
                else if (names.some(n => /manhwa/i.test(n))) mangaType = "Manhwa"
                else if (names.some(n => /manga/i.test(n))) mangaType = "Manga"
              }
            }
          }
        }
      }
    } catch { /* ignore */ }
  }

  // 3. Sinopsis — prioritas dari blok HTML langsung (lebih lengkap dari meta yang terpotong ~160 char)
  let sinopsis: string | undefined

  // Prioritas 1: div itemprop="description" — lokasi pasti di komik7
  const descDivMatch = html.match(/<div[^>]*itemprop="description"[^>]*>([\s\S]*?)<\/div>/i)
  if (descDivMatch) {
    let raw = descDivMatch[1]
      .replace(/<script[\s\S]*?<\/script>/gi, "")
      .replace(/<style[\s\S]*?<\/style>/gi, "")
      .replace(/<[^>]+>/g, " ")
      .replace(/\s+/g, " ")
      .trim()
    raw = decodeHtml(raw)
    if (raw.length >= 30) sinopsis = raw
  }

  // Prioritas 2: Heading "Sinopsis" → ambil semua paragraf berikutnya
  if (!sinopsis || sinopsis.length < 30) {
    const sinopsisBlockMatch = html.match(
      /(?:Sinopsis|Synopsis)[^<]*<\/h[2-4]>([\s\S]*?)(?=<(?:table|div[^>]*class="[^"]*(?:manga-info|series-info|post-info|info-manga|chapter|eplister))[^>]*>|<h[2-4][^>]*>(?:Chapter|Daftar))/i
    )
    if (sinopsisBlockMatch) {
      let raw = sinopsisBlockMatch[1]
        .replace(/<script[\s\S]*?<\/script>/gi, "")
        .replace(/<style[\s\S]*?<\/style>/gi, "")
        .replace(/<[^>]+>/g, " ")
        .replace(/\s+/g, " ")
        .trim()
      raw = decodeHtml(raw)
      const cutoff = raw.search(/(?:Dirilis|Penulis|Serialisasi|Status|Artist)\s*:\s*\S|Dirilis\s+\d{4}/i)
      if (cutoff > 30) raw = raw.slice(0, cutoff).trim()
      if (raw.length >= 30) sinopsis = raw
    }
  }

  // Prioritas 3: div dengan class summary/description (tema MangaStream/Madara)
  if (!sinopsis || sinopsis.length < 30) {
    const summaryMatch = html.match(
      /<div[^>]*class="[^"]*(?:summary__content|manga-excerpt|entry-summary|description-summary)[^"]*"[^>]*>([\s\S]*?)<\/div>/i
    )
    if (summaryMatch) {
      let raw = summaryMatch[1]
        .replace(/<script[\s\S]*?<\/script>/gi, "")
        .replace(/<[^>]+>/g, " ")
        .replace(/\s+/g, " ")
        .trim()
      raw = decodeHtml(raw)
      if (raw.length >= 30) sinopsis = raw
    }
  }

  // Prioritas 4: og:description (sering terpotong ~160 char)
  if (!sinopsis || sinopsis.length < 30) {
    const ogDescMatch =
      html.match(/<meta[^>]+property="og:description"[^>]+content="([^"]+)"/) ||
      html.match(/<meta[^>]+content="([^"]+)"[^>]+property="og:description"/)
    if (ogDescMatch) sinopsis = decodeHtml(ogDescMatch[1])
  }

  // Prioritas 5: meta name="description"
  if (!sinopsis || sinopsis.length < 30) {
    const metaDescMatch =
      html.match(/<meta[^>]+name="description"[^>]+content="([^"]+)"/) ||
      html.match(/<meta[^>]+content="([^"]+)"[^>]+name="description"/)
    if (metaDescMatch) sinopsis = decodeHtml(metaDescMatch[1])
  }

  // 4. Score — coba berbagai pola HTML komik7
  let score: string | undefined
  // Pola: nilai rating dalam span/div sebelum atau sesudah label "Rating"
  const scorePatterns = [
    /(?:rating|nilai)[^<]*<\/[^>]+>\s*<[^>]+>\s*(\d+(?:[.,]\d+)?)/i,
    /(\d+(?:[.,]\d+)?)\s*<\/[^>]+>\s*[^<]*(?:rating|score)/i,
    /class="[^"]*(?:rating|score)[^"]*"[^>]*>\s*(\d+(?:[.,]\d+)?)/i,
    /itemprop="ratingValue"[^>]*>\s*(\d+(?:[.,]\d+)?)/i,
    /ratingValue[^>]*content="(\d+(?:[.,]\d+)?)"/i,
  ]
  for (const pat of scorePatterns) {
    const m = html.match(pat)
    if (m) { score = m[1].replace(",", "."); break }
  }

  // 5. Status — pola HTML komik7: Status <i>Ongoing</i>
  let status: string | undefined
  const statusPatterns = [
    /Status\s*<i>(Ongoing|Completed|Hiatus)<\/i>/i,
    /Status\s*<\/(?:b|strong|span|td|th|dt)[^>]*>\s*(?:<[^>]+>)*\s*(Ongoing|Completed|Hiatus|Tamat|Berlangsung)/i,
    /Status[^<]*<\/[^>]+>\s*<[^>]+>\s*(Ongoing|Completed|Hiatus|Tamat|Berlangsung)/i,
    /"status"[^>]*>\s*<[^>]+>\s*(Ongoing|Completed|Hiatus)/i,
    /(?:Ongoing|Completed|Hiatus|Tamat|Berlangsung)(?=\s*<\/(?:span|a|em|td|li|i))/i,
  ]
  for (const pat of statusPatterns) {
    const m = html.match(pat)
    if (m) {
      status = m[1] || m[0].match(/(Ongoing|Completed|Hiatus|Tamat|Berlangsung)/i)?.[1]
      // Normalize ke English
      if (status?.toLowerCase() === "tamat") status = "Completed"
      if (status?.toLowerCase() === "berlangsung") status = "Ongoing"
      break
    }
  }

  // 6. Author & Artist
  let author: string | undefined
  let artist: string | undefined
  const authorMatch = html.match(/Penulis\s*<\/[^>]+>\s*<[^>]+>([^<]+)</)
  if (authorMatch) author = decodeHtml(authorMatch[1].trim())
  const artistMatch = html.match(/Artist\s*<\/[^>]+>\s*<[^>]+>([^<]+)</)
  if (artistMatch) artist = decodeHtml(artistMatch[1].trim())

  // 7. Genre — dari link /genres/[slug]/
  const genreMatches = [...html.matchAll(/\/genres\/([^/]+)\/[^>]*>([^<]+)</gi)]
  const genres = genreMatches
    .map(m => decodeHtml(m[2].trim()))
    .filter(g => g.length > 0 && g.length < 30)

  return { mangaType, sinopsis, thumbnail, score, status, author, artist, genres }
}

export async function GET(req: NextRequest) {
  const slug = new URL(req.url).searchParams.get("slug")
  if (!slug) return NextResponse.json({}, { status: 400 })

  try {
    const detail = await cached(
      `komiku:detail:v3:${slug}`,
      TTL.seriesDetail,
      () => scrapeDetail(slug)
    )
    return NextResponse.json(detail)
  } catch {
    return NextResponse.json({})
  }
}
