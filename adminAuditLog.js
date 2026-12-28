// adminAuditLog.js
// Helper pour écrire une entrée dans le journal d'audit admin.
// Usage : await logAdminAction(db, { actorUid, action, targetId, before, after, meta });

const COLLECTION = "admin_audit_log";

/**
 * Écrit une entrée dans le journal d'audit admin.
 *
 * @param {FirebaseFirestore.Firestore} db
 * @param {Object} params
 * @param {string} params.actorUid - UID de l'admin qui a fait l'action
 * @param {string} params.action - Code de l'action (ex: "block_user", "change_order_status")
 * @param {string} [params.targetId] - ID de la cible (uid, commandeId, code, campaignId...)
 * @param {Object} [params.before] - État avant (optionnel)
 * @param {Object} [params.after] - État après (optionnel)
 * @param {Object} [params.meta] - Métadonnées libres (optionnel)
 * @returns {Promise<void>}
 */
async function logAdminAction(db, { actorUid, action, targetId, before, after, meta }) {
  if (!db) {
    console.error("[AUDIT] db manquant, impossible de logger l'action:", action);
    return;
  }
  if (!actorUid || !action) {
    console.error("[AUDIT] actorUid ou action manquant:", { actorUid, action });
    return;
  }

  try {
    await db.collection(COLLECTION).add({
      actorUid,
      action,
      targetId: targetId ?? null,
      before: before ?? null,
      after: after ?? null,
      meta: meta ?? null,
      timestamp: new Date(),
    });
  } catch (error) {
    // Ne jamais faire échouer une action admin parce que le log a échoué.
    // On log l'erreur, mais on ne propage pas.
    console.error("[AUDIT] Erreur écriture log:", error.message, {
      actorUid,
      action,
      targetId,
    });
  }
}

async function logAdminActionStrict(db, { actorUid, action, targetId, before, after, meta }) {
  if (!db) {
    throw new Error("[AUDIT STRICT] db manquant, action refusée: " + action);
  }
  if (!actorUid || !action) {
    throw new Error("[AUDIT STRICT] actorUid ou action manquant");
  }

  await db.collection(COLLECTION).add({
    actorUid,
    action,
    targetId: targetId ?? null,
    before: before ?? null,
    after: after ?? null,
    meta: meta ?? null,
    timestamp: new Date(),
  });
}

module.exports = { logAdminAction, logAdminActionStrict };