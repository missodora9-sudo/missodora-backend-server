const express = require("express");
const {
  creerCampagneBrouillon,
  archiverCampagne,
  publierCampagneBrouillon,
  retirerProjectionFlash,
  listerCampagnes,
  lireCampagne,
  retirerCampagneHistorique,
  classerCampagne,
  reconcilierCampagnesExpirees,
  reponseReconciliationExpiree,
  reconcilierProjectionsPubliques,
  reponseReconciliationProjections,
  reponsePublicationFlashDesactivee,
} = require("../flashCampaigns");

function creerRouteurAdminFlashCampaigns({ db, requireAdmin, logAdminAction }) {
  const router = express.Router();

  router.get("/admin/flash-sale", requireAdmin, async (req, res) => {
    try {
      if (!db) {
        return res.status(503).json({ error: "Firestore indisponible" });
      }

      const docSnap = await db.collection("flash_sales").doc("active_sale").get();

      if (!docSnap.exists) {
        return res.json({ success: true, flashSale: null });
      }

      const data = docSnap.data();
      const endTimestamp = Number(data.endTimestamp || 0);
      const isActive = endTimestamp > Date.now();

      return res.json({
        success: true,
        flashSale: {
          ...data,
          isActive,
          timeLeft: isActive ? Math.floor((endTimestamp - Date.now()) / 1000) : 0,
        },
      });
    } catch (error) {
      console.error("[ADMIN] Erreur lecture vente flash:", error);
      return res
        .status(500)
        .json({ error: "Impossible de charger la vente flash" });
    }
  });

  function envoyerResultatCampagne(res, error) {
    const status = Number.isInteger(error.status) ? error.status : 500;

    if (status >= 500) {
      console.error("[ADMIN] Erreur campagne flash:", error);
    }

    return res.status(status).json({
      error: error.code || "CAMPAGNE_FLASH_IMPOSSIBLE",
      message:
        status >= 500 ? "Impossible de traiter la campagne flash" : error.message,
    });
  }

  // Publication volontairement coupée : le paiement ne réserve pas encore les quotas.
  router.post("/admin/flash-sale", requireAdmin, (req, res) => {
    const reponse = reponsePublicationFlashDesactivee();
    return res.status(reponse.status).json(reponse.body);
  });

  router.post("/admin/flash-campaigns", requireAdmin, async (req, res) => {
    try {
      if (!db) {
        return res.status(503).json({ error: "Firestore indisponible" });
      }

        const campagne = await creerCampagneBrouillon({
        db,
        adminUid: req.adminUid,
        produitsDetail: req.body?.produitsDetail,
        dureeHeures: req.body?.dureeHeures,
      });

      await logAdminAction(db, {
        actorUid: req.adminUid,
        action: "create_flash_campaign",
        targetId: campagne.campaignId,
        before: null,
        after: {
          status: campagne.status,
          published: campagne.published,
          dureeHeures: campagne.dureeHeures,
          produitsCount: campagne.produitsDetail?.length ?? 0,
        },
      });

      return res.status(201).json({
        success: true,
        published: false,
        status: "draft",
        campagne,
      });
    } catch (error) {
      return envoyerResultatCampagne(res, error);
    }
  });

  function presenterCampagneFlash(campagne, maintenantMs) {
    const presentation = classerCampagne(campagne, maintenantMs);
    return {
      ...campagne,
      presentation: {
        espace: presentation.espace,
        libelle: presentation.libelle,
      },
    };
  }

  router.get("/admin/flash-campaigns", requireAdmin, async (req, res) => {
    try {
      if (!db) {
        return res.status(503).json({ error: "Firestore indisponible" });
      }

      const maintenantMs = Date.now();
      const campagnes = await listerCampagnes({
        db,
        adminUid: req.adminUid,
      });

      return res.json({
        success: true,
        campagnes: campagnes.map((campagne) =>
          presenterCampagneFlash(campagne, maintenantMs),
        ),
      });
    } catch (error) {
      return envoyerResultatCampagne(res, error);
    }
  });

  router.post("/admin/flash-campaigns/reconcile-expired", requireAdmin, async (req, res) => {
    try {
      if (!db) {
        return res.status(503).json({ error: "Firestore indisponible" });
      }

            const resultat = await reconcilierCampagnesExpirees({
        db,
        adminUid: req.adminUid,
      });

      await logAdminAction(db, {
        actorUid: req.adminUid,
        action: "reconcile_expired_flash_campaigns",
        targetId: null,
        before: null,
        after: {
         examinees: resultat.examinees ?? 0,
         fermees: resultat.fermees ?? 0,
         erreurs: Array.isArray(resultat.erreurs) ? resultat.erreurs.length : 0,
},
      });

      const reponse = reponseReconciliationExpiree(resultat);

      return res.status(reponse.status).json(reponse.body);
    } catch (error) {
      return envoyerResultatCampagne(res, error);
    }
  });

  router.post("/admin/flash-campaigns/reconcile-projections", requireAdmin, async (req, res) => {
    try {
      if (!db) {
        return res.status(503).json({ error: "Firestore indisponible" });
      }

            const resultat = await reconcilierProjectionsPubliques({
        db,
        adminUid: req.adminUid,
      });

      await logAdminAction(db, {
        actorUid: req.adminUid,
        action: "reconcile_flash_projections",
        targetId: null,
        before: null,
        after: {
          examinees: resultat.examinees,
          creees: resultat.creees,
          actualisees: resultat.actualisees,
          inchangees: resultat.inchangees,
          ignorees: resultat.ignorees,
          erreurs: Array.isArray(resultat.erreurs) ? resultat.erreurs.length : 0,
        },
      });

      const reponse = reponseReconciliationProjections(resultat);

      return res.status(reponse.status).json(reponse.body);
    } catch (error) {
      return envoyerResultatCampagne(res, error);
    }
  });

  router.get("/admin/flash-campaigns/:campaignId", requireAdmin, async (req, res) => {
    try {
      if (!db) {
        return res.status(503).json({ error: "Firestore indisponible" });
      }

      const maintenantMs = Date.now();
      const campagne = await lireCampagne({
        db,
        adminUid: req.adminUid,
        campaignId: req.params.campaignId,
      });

      return res.json({
        success: true,
        campagne: presenterCampagneFlash(campagne, maintenantMs),
      });
    } catch (error) {
      return envoyerResultatCampagne(res, error);
    }
  });

  router.post("/admin/flash-campaigns/:campaignId/publish", requireAdmin, async (req, res) => {
    try {
      if (!db) {
        return res.status(503).json({ error: "Firestore indisponible" });
      }

            const resultat = await publierCampagneBrouillon({
        db,
        adminUid: req.adminUid,
        campaignId: req.params.campaignId,
      });

      await logAdminAction(db, {
        actorUid: req.adminUid,
        action: "publish_flash_campaign",
        targetId: req.params.campaignId,
        before: { status: "draft", published: false },
        after: { status: "active", published: true },
      });

      return res.json({
        success: true,
        published: true,
        status: "active",
        campagne: resultat.campagne,
        projection: resultat.projection,
      });
    } catch (error) {
      return envoyerResultatCampagne(res, error);
    }
  });

  router.post("/admin/flash-campaigns/:campaignId/archive-historique", requireAdmin, async (req, res) => {
    try {
      if (!db) {
        return res.status(503).json({ error: "Firestore indisponible" });
      }

            const resultat = await retirerCampagneHistorique({
        db,
        adminUid: req.adminUid,
        campaignId: req.params.campaignId,
      });

      await logAdminAction(db, {
        actorUid: req.adminUid,
        action: "archive_flash_campaign_historique",
        targetId: req.params.campaignId,
        before: { historyArchived: false },
        after: { historyArchived: true },
        meta: { dejaArchivee: resultat.dejaArchivee },
      });

      return res.json({
        success: true,
        historyArchived: true,
        dejaArchivee: resultat.dejaArchivee,
        campagne: resultat.campagne,
      });
    } catch (error) {
      return envoyerResultatCampagne(res, error);
    }
  });

  router.post("/admin/flash-campaigns/:campaignId/close", requireAdmin, async (req, res) => {
    try {
      if (!db) {
        return res.status(503).json({ error: "Firestore indisponible" });
      }

      const resultat = await archiverCampagne({
        db,
        adminUid: req.adminUid,
        campaignId: req.params.campaignId,
      });

      return res.json({
        success: true,
        published: false,
        dejaFermee: resultat.dejaFermee,
        campagne: resultat.campagne,
      });
    } catch (error) {
      return envoyerResultatCampagne(res, error);
    }
  });

  router.delete("/admin/flash-sale", requireAdmin, async (req, res) => {
    try {
      if (!db) {
        return res.status(503).json({ error: "Firestore indisponible" });
      }

      const resultat = await retirerProjectionFlash({
        db,
        adminUid: req.adminUid,
        campaignId:
          typeof req.query?.campaignId === "string"
            ? req.query.campaignId
            : req.body?.campaignId,
      });
      return res.json({ success: true, supprimee: resultat.supprimee });
    } catch (error) {
      return envoyerResultatCampagne(res, error);
    }
  });

  return router;
}

module.exports = { creerRouteurAdminFlashCampaigns };
