import { timingSafeEqual } from "node:crypto"
import { connect } from "framer-api"

export const runtime = "nodejs"

type JsonObject = Record<string, unknown>

function asObject(value: unknown): JsonObject | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as JsonObject
    : null
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : ""
}

function slugify(value: string): string {
  return value
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
}

function secretMatches(received: string, expected: string): boolean {
  const a = Buffer.from(received)
  const b = Buffer.from(`Bearer ${expected}`)
  return a.length === b.length && timingSafeEqual(a, b)
}

function imageData(value: unknown): { url: string; alt: string } | null {
  if (typeof value === "string") return { url: value.trim(), alt: "" }
  const image = asObject(value)
  if (!image) return null
  return {
    url: text(image.url ?? image.src),
    alt: text(image.alt ?? image.altText)
  }
}

function htmlBody(article: JsonObject): { value: string; contentType: "html" | "markdown" } {
  const raw = article.bodyHtml ?? article.body ?? article.content ?? article.articleBody
  const body = asObject(raw)
  const value = typeof raw === "string"
    ? raw.trim()
    : text(body?.html ?? body?.content ?? body?.text)
  const format = text(article.bodyFormat ?? article.contentType).toLowerCase()
  return { value, contentType: format === "markdown" ? "markdown" : "html" }
}

function dateValue(value: unknown): string | null {
  const input = text(value)
  if (!input) return null
  const date = new Date(input)
  if (Number.isNaN(date.getTime())) return null
  return date.toISOString()
}

export async function POST(request: Request) {
  const apiKey = process.env.FRAMER_API_KEY
  const projectUrl = process.env.FRAMER_PROJECT_URL
  const webhookSecret = process.env.ORKOSI_WEBHOOK_SECRET

  if (!apiKey || !projectUrl || !webhookSecret) {
    return Response.json({ ok: false, error: "Server environment is not configured." }, { status: 500 })
  }

  if (!secretMatches(request.headers.get("authorization") ?? "", webhookSecret)) {
    return Response.json({ ok: false, error: "Unauthorized." }, { status: 401 })
  }

  let payload: JsonObject
  try {
    const parsed: unknown = await request.json()
    const object = asObject(parsed)
    if (!object) return Response.json({ ok: false, error: "Expected a JSON object." }, { status: 400 })
    payload = object
  } catch {
    return Response.json({ ok: false, error: "Invalid JSON." }, { status: 400 })
  }

  // Accept a top-level article or a common nested article/data envelope.
  const article = asObject(payload.article) ?? asObject(payload.data) ?? payload
  const title = text(article.title ?? article.name)
  const suppliedSlug = text(article.slug ?? article.urlSlug)
  const slug = slugify(suppliedSlug || title)
  const excerpt = text(article.excerpt ?? article.summary ?? article.description)
  const categoryValue = article.category ?? article.categories
  const category = Array.isArray(categoryValue)
    ? categoryValue.map(text).filter(Boolean).join(", ")
    : text(categoryValue)
  const published = dateValue(article.publishedAt ?? article.published ?? article.date)
  const cover = imageData(article.coverImage ?? article.featuredImage ?? article.image)
  const body = htmlBody(article)

  if (!title || !slug || !body.value) {
    return Response.json({
      ok: false,
      error: "Article needs a title, a usable slug, and body content."
    }, { status: 400 })
  }

  if (cover?.url && !/^https?:\/\//iu.test(cover.url)) {
    return Response.json({ ok: false, error: "Cover image must be a public http(s) URL." }, { status: 400 })
  }

  let framer: Awaited<ReturnType<typeof connect>> | undefined
  try {
    framer = await connect(projectUrl, apiKey)
    const collectionName = process.env.FRAMER_COLLECTION_NAME ?? "Blog Articles"
    const collections = await framer.getCollections()
    const collection = collections.find(
      (item: { name?: string }) => item.name?.toLowerCase() === collectionName.toLowerCase()
    )

    if (!collection) {
      return Response.json({ ok: false, error: `Framer collection not found: ${collectionName}` }, { status: 404 })
    }

    const fields = await collection.getFields()
    const field = (name: string) => fields.find(
      (item: { name?: string }) => item.name?.toLowerCase() === name.toLowerCase()
    )
    const titleField = field("Title")
    const excerptField = field("Excerpt")
    const categoryField = field("Category")
    const publishedField = field("Published")
    const coverField = field("Cover Image")
    const bodyField = field("Article Body")

    if (!titleField || !excerptField || !categoryField || !bodyField) {
      return Response.json({ ok: false, error: "Expected Blog Articles fields are missing in Framer." }, { status: 500 })
    }

    const fieldData: Record<string, any> = {
      [titleField.id]: { type: "string", value: title },
      [excerptField.id]: { type: "string", value: excerpt },
      [categoryField.id]: { type: "string", value: category },
      [bodyField.id]: { type: "formattedText", value: body.value, contentType: body.contentType }
    }

    if (published && publishedField) {
      fieldData[publishedField.id] = { type: "date", value: published }
    }
    if (cover?.url && coverField) {
      fieldData[coverField.id] = { type: "image", value: cover.url, alt: cover.alt || title }
    }



const existingItems = await collection.getItems()
const existing = existingItems.find(
  (item: { slug?: string }) => item.slug === slug
)

if (existing) {
  await collection.addItems([{
    id: existing.id,
    slug,
    draft: false,
    fieldData
  }])
} else {
  await collection.addItems([{
    slug,
    draft: false,
    fieldData
  }])
}

return Response.json({
  ok: true,
  result: existing ? "updated" : "published",
  slug
})
  } catch (error) {
    console.error("Orkosi → Framer publish failed:", error)
    return Response.json(
      { ok: false, error: "Framer could not save this article." },
      { status: 500 }
    )
  } finally {
    await framer?.disconnect()
  }
}
