const express = require("express");
const {
  COLLECTION_DISPONIBILITE,
  lireBooleenDisponible,
  lireCarteDisponibilite,
  disponibiliteProduit,
} = require("../productAvailability");

function creerRouteurAdminProducts({
  db,
  requireAdmin,
  logAdminAction,
  FieldValue,
  ALL_PRODUCTS,
  PRODUCT_BY_ID,
}) {
  const router = express.Router();

  router.get("/admin/products", requireAdmin, async (req, res) => {
    try {
      if (!db) {
        return res.status(503).json({ error: "Firestore indisponible" });
      }

      const carte = await lireCarteDisponibilite(db);
      const products = ALL_PRODUCTS.map((produit) => {
        const productId = String(produit.id);
        return {
          productId,
          nom: produit.nom || "",
          collection: produit.collection || "",
          disponible: disponibiliteProduit(carte, productId),
        };
      });

      return res.json({ products });
    } catch (error) {
      console.error("[ADMIN] Lecture disponibilité produits impossible:", error);
      return res
        .status(500)
        .json({ error: "Impossible de charger les produits" });
    }
  });

  router.post(
    "/admin/products/:productId/availability",
    requireAdmin,
    async (req, res) => {
      try {
        if (!db) {
          return res.status(503).json({ error: "Firestore indisponible" });
        }

        const productId = String(req.params.productId || "").trim();
        if (!productId || !PRODUCT_BY_ID.has(productId)) {
          return res.status(404).json({ error: "PRODUIT_INCONNU" });
        }

        const disponible = lireBooleenDisponible(req.body?.disponible);
        if (disponible === null) {
          return res.status(400).json({
            error: "DISPONIBILITE_INVALIDE",
            message: "Le champ disponible doit être true ou false.",
          });
        }

        const produit = PRODUCT_BY_ID.get(productId);
        await db.collection(COLLECTION_DISPONIBILITE).doc(productId).set({
          productId,
          disponible,
          updatedAt: FieldValue.serverTimestamp(),
          updatedBy: req.adminUid,
        });

        await logAdminAction(db, {
          actorUid: req.adminUid,
          action: "change_product_availability",
          targetId: productId,
          before: null,
          after: { disponible },
          meta: { nom: produit.nom || "" },
        });

        const enregistre = await db
          .collection(COLLECTION_DISPONIBILITE)
          .doc(productId)
          .get();
        const data = enregistre.exists ? enregistre.data() || {} : {};

        return res.json({
          productId,
          nom: produit.nom || "",
          disponible: data.disponible === true,
        });
      } catch (error) {
        console.error("[ADMIN] Écriture disponibilité impossible:", error);
        return res
          .status(500)
          .json({ error: "Impossible de modifier la disponibilité" });
      }
    },
  );

  return router;
}

module.exports = { creerRouteurAdminProducts };
