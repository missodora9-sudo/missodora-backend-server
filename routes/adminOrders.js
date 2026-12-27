const express = require("express");

function creerRouteurAdminOrders({
  db,
  requireAdmin,
  getCommandeClientInfo,
  toISO,
  STATUTS_COMMANDE,
  logAdminAction,
}) {
  const router = express.Router();

  // =====================================================
  // 📦 LISTE DE TOUTES LES COMMANDES (ADMIN)
  // =====================================================

  router.get("/admin/orders", requireAdmin, async (req, res) => {
    try {
      if (!db) {
        return res.status(503).json({ error: "Firestore indisponible" });
      }

      const limitRaw = parseInt(req.query.limit, 10);
      const limit = Number.isFinite(limitRaw)
        ? Math.min(Math.max(limitRaw, 1), 200)
        : 100;

      const statutFilter = String(req.query.statut || "")
        .trim()
        .toLowerCase();
      const searchFilter = String(req.query.search || "")
        .trim()
        .toLowerCase();

      let curseurDate = null;
      if (req.query.cursor) {
        try {
          const decode = Buffer.from(String(req.query.cursor), "base64url").toString("utf8");
          const d = new Date(decode);
          if (!Number.isNaN(d.getTime())) {
            curseurDate = d;
          }
        } catch (_) {
          return res.status(400).json({ error: "Curseur de pagination invalide" });
        }
        if (!curseurDate) {
          return res.status(400).json({ error: "Curseur de pagination invalide" });
        }
      }

      const fetchLimit = limit + 1;

      let q = db.collection("commandes");
      if (statutFilter) {
        q = q.where("statut", "==", statutFilter);
      }
      q = q.orderBy("createdAt", "desc");

      if (curseurDate) {
        q = q.startAfter(curseurDate);
      }

      const searchLimit = searchFilter ? Math.min(fetchLimit * 5, 500) : fetchLimit;
      q = q.limit(searchLimit);

      const snapshot = await q.get();

      const clientsParCommande = new Map();
      await Promise.all(
        snapshot.docs.map(async (docSnap) => {
          const data = docSnap.data();
          const client = await getCommandeClientInfo(data);
          clientsParCommande.set(docSnap.id, client);
        }),
      );

      let orders = snapshot.docs
        .map((docSnap) => {
          const data = docSnap.data();
          const client = clientsParCommande.get(docSnap.id) || {};
          return {
            id: docSnap.id,
            userId: data.userId || null,
            clientEmail: client.email || null,
            clientName: client.displayName || null,
            clientDisabled: client.disabled,
            statut: data.statut || "inconnu",
            total: Number(data.total || 0),
            montantRecalcule: Number(data.montantRecalcule || 0),
            reductionAppliquee: Number(data.reductionAppliquee || 0),
            codePromo: data.codePromo || null,
            articlesCount: Array.isArray(data.articles)
              ? data.articles.length
              : 0,
            articles: Array.isArray(data.articles) ? data.articles : [],
            adresseLivraison: data.adresseLivraison || null,
            stripePaymentStatus: data.stripePaymentStatus || null,
            datePaiement: toISO(data.datePaiement),
            createdAt: toISO(data.createdAt),
            updatedAt: toISO(data.updatedAt),
          };
        })
        .filter((o) => {
          if (!searchFilter) return true;
          return (
            (o.clientEmail || "").toLowerCase().includes(searchFilter) ||
            (o.clientName || "").toLowerCase().includes(searchFilter) ||
            o.id.toLowerCase().includes(searchFilter) ||
            (o.userId || "").toLowerCase().includes(searchFilter)
          );
        });

      let nextCursor = null;
      if (orders.length > limit) {
        orders = orders.slice(0, limit);
        const dernier = orders[orders.length - 1];
        if (dernier && dernier.createdAt) {
          nextCursor = Buffer.from(String(dernier.createdAt), "utf8").toString("base64url");
        }
      } else if (snapshot.docs.length === searchLimit && searchFilter) {
        const dernierDoc = snapshot.docs[snapshot.docs.length - 1];
        const dernierData = dernierDoc.data();
        const dernierDate = dernierData.createdAt;
        if (dernierDate && typeof dernierDate.toDate === "function") {
          nextCursor = Buffer.from(
            dernierDate.toDate().toISOString(),
            "utf8",
          ).toString("base64url");
        }
      }

      return res.json({
        success: true,
        orders,
        count: orders.length,
        nextCursor,
      });
    } catch (error) {
      console.error("Erreur liste commandes admin:", error);
      return res
        .status(500)
        .json({ error: "Impossible de récupérer les commandes" });
    }
  });
  // =====================================================
  // 📦 DÉTAIL D'UNE COMMANDE (ADMIN)
  // =====================================================

  router.get("/admin/orders/:id", requireAdmin, async (req, res) => {
    try {
      if (!db) {
        return res.status(503).json({ error: "Firestore indisponible" });
      }

      const orderId = String(req.params.id || "").trim();
      if (!orderId) {
        return res.status(400).json({ error: "ID commande requis" });
      }

      const docSnap = await db.collection("commandes").doc(orderId).get();
      if (!docSnap.exists) {
        return res.status(404).json({ error: "Commande introuvable" });
      }

      const data = docSnap.data();

      const client = await getCommandeClientInfo(data);

      return res.json({
        success: true,
        order: {
          id: docSnap.id,
          userId: data.userId || null,
          client,
          statut: data.statut || "inconnu",
          total: Number(data.total || 0),
          montantRecalcule: Number(data.montantRecalcule || 0),
          reductionAppliquee: Number(data.reductionAppliquee || 0),
          codePromo: data.codePromo || null,
          articles: Array.isArray(data.articles) ? data.articles : [],
          adresseLivraison: data.adresseLivraison || null,
          stripePaymentIntentId: data.stripePaymentIntentId || null,
          stripePaymentStatus: data.stripePaymentStatus || null,
          datePaiement: toISO(data.datePaiement),
          createdAt: toISO(data.createdAt),
          updatedAt: toISO(data.updatedAt),
        },
      });
    } catch (error) {
      console.error("Erreur détail commande admin:", error);
      return res.status(500).json({ error: "Impossible de charger la commande" });
    }
  });

  router.put("/admin/orders/:id/status", requireAdmin, async (req, res) => {
    try {
      if (!db) {
        return res.status(503).json({ error: "Firestore indisponible" });
      }

      const commandeId = String(req.params.id || "").trim();
      const nouveauStatut = String(req.body?.statut || "")
        .trim()
        .toLowerCase();

      if (!commandeId) {
        return res.status(400).json({ error: "ID commande requis" });
      }

      if (!STATUTS_COMMANDE.includes(nouveauStatut)) {
        return res.status(400).json({
          error: "Statut invalide",
          statutsAutorises: STATUTS_COMMANDE,
        });
      }

      const commandeRef = db.collection("commandes").doc(commandeId);
      const commandeSnap = await commandeRef.get();

      if (!commandeSnap.exists) {
        return res.status(404).json({ error: "Commande introuvable" });
      }

      const commande = commandeSnap.data();
      const ancienStatut = String(commande.statut || "")
        .trim()
        .toLowerCase();

      if (ancienStatut === "annulée") {
        return res.status(409).json({
          error: "Une commande annulée ne peut plus changer de statut.",
        });
      }

      if (
        nouveauStatut === "annulée" &&
        ["expédiée", "livrée"].includes(ancienStatut)
      ) {
        return res.status(409).json({
          error: "Une commande expédiée ou livrée ne peut pas être annulée.",
        });
      }

      await commandeRef.update({
        statut: nouveauStatut,
        statutModifiePar: req.adminUid,
        statutModifieLe: new Date(),
      });

      await logAdminAction(db, {
        actorUid: req.adminUid,
        action: "change_order_status",
        targetId: commandeId,
        before: { statut: ancienStatut },
        after: { statut: nouveauStatut },
      });

      console.log(
        `[ADMIN] Commande ${commandeId} : ${ancienStatut} → ${nouveauStatut} (par ${req.adminUid})`,
      );

      return res.json({
        success: true,
        commandeId,
        ancienStatut,
        nouveauStatut,
      });
    } catch (error) {
      console.error("[ADMIN] Erreur changement statut commande:", error);
      return res
        .status(500)
        .json({ error: "Impossible de modifier le statut de la commande" });
    }
  });

  return router;
}

module.exports = { creerRouteurAdminOrders };
