/**
 * Per-user UI preferences — a single client-owned JSON blob, so whatever
 * arrangement a user leaves (units, expanded panels, panel order, replay
 * speed) is exactly what they find on their next login, on any machine.
 */
import { Router } from 'express'
import { eq } from 'drizzle-orm'
import { db, schema } from '../db/client'
import { requireUser } from '../middleware/currentUser'

const router = Router()

const MAX_PREFS_BYTES = 16_384

router.get('/', requireUser, async (req, res) => {
  const rows = await db
    .select()
    .from(schema.userPrefs)
    .where(eq(schema.userPrefs.userId, req.user!.id))
    .limit(1)
  res.json({ prefs: rows[0]?.prefs ?? {} })
})

router.put('/', requireUser, async (req, res) => {
  const { prefs } = (req.body ?? {}) as { prefs?: unknown }
  if (!prefs || typeof prefs !== 'object' || Array.isArray(prefs)) {
    res.status(400).json({ error: 'prefs object required' })
    return
  }
  if (JSON.stringify(prefs).length > MAX_PREFS_BYTES) {
    res.status(413).json({ error: 'prefs too large' })
    return
  }
  await db
    .insert(schema.userPrefs)
    .values({ userId: req.user!.id, prefs: prefs as object, updatedAt: new Date() })
    .onConflictDoUpdate({
      target: schema.userPrefs.userId,
      set: { prefs: prefs as object, updatedAt: new Date() },
    })
  res.json({ ok: true })
})

export default router
