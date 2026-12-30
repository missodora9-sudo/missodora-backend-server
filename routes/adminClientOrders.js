const express = require("express");
const { AggregateField } = require("firebase-admin/firestore");
const {
  STATUTS_CHIFFRE_AFFAIRES,
  chiffreAffairesDepuisCumulCentimes,
} = require("../adminStats");

function creerRouteurAdminClientOrders({
  db,
  requireAdmin,
  FieldPath,
  TAILLE_PAGE_COMMANDES_CLIENT,
  identifiantClientAdmin,
  commandeDuClient,
  formaterCommandeClient,
  decoderCurseurCommandesClient,
  requeteRefuseeFauteIndex,
  valeurCurseurDate,
  decrireDateCurseur,
  encoderCurseurCommandesClient,
  champDatePresent,
  comparerDatesCommandes,
}) {
  const router = express.Router();

  // =====================================================
  // 📦 COMMANDES D'UN CLIENT (ADMIN)
  // =====================================================

  async function refuserCurseurEtranger(uid, id) {
    const curseurDoc = await db.collection("commandes").doc(id).get();
    if (curseurDoc.exists && !commandeDuClient(curseurDoc.data(), uid))
      return true;
    return false;
  }

  async function pageCommandesClientTriee(uid, curseur) {
    const orders = [];
    const dejaVus = new Set();
    let nextCursor = null;
    let phase = curseur.phase;

    const ajouter = (docSnap) => {
      if (dejaVus.has(docSnap.id)) return;
      const ligne = formaterCommandeClient(docSnap, uid);
      if (!ligne) return;
      dejaVus.add(docSnap.id);
      orders.push(ligne);
    };

    if (phase === "dated") {
      let requete = db
        .collection("commandes")
        .where("userId", "==", uid)
        .orderBy("createdAt", "desc")
        .orderBy(FieldPath.documentId(), "desc")
        .limit(TAILLE_PAGE_COMMANDES_CLIENT);
      if (curseur.id) {
        if (await refuserCurseurEtranger(uid, curseur.id)) return { erreur: 400 };
        if (curseur.createdAt && curseur.createdAt.kind === "opaque") {
          const curseurDoc = await db
            .collection("commandes")
            .doc(curseur.id)
            .get();
          if (!curseurDoc.exists) {
            const error = new Error("Curseur opaque sans document");
            error.secours = true;
            throw error;
          }
          requete = requete.startAfter(curseurDoc);
        } else {
          const position = valeurCurseurDate(curseur.createdAt);
          if (
            position === undefined &&
            !(curseur.createdAt && curseur.createdAt.kind === "null")
          ) {
            return { erreur: 400 };
          }
          requete = requete.startAfter(position, curseur.id);
        }
      }
      const snapshot = await requete.get();
      for (const docSnap of snapshot.docs) ajouter(docSnap);
      if (snapshot.size === TAILLE_PAGE_COMMANDES_CLIENT) {
        const dernier = snapshot.docs[snapshot.docs.length - 1];
        const createdAt = decrireDateCurseur(dernier.get("createdAt"));
        if (createdAt) {
          nextCursor = encoderCurseurCommandesClient({
            phase: "dated",
            id: dernier.id,
            createdAt,
          });
        }
      } else {
        phase = "undated";
      }
    }

    if (
      phase === "undated" &&
      !nextCursor &&
      orders.length < TAILLE_PAGE_COMMANDES_CLIENT
    ) {
      if (
        curseur.phase === "undated" &&
        (await refuserCurseurEtranger(uid, curseur.id))
      ) {
        return { erreur: 400 };
      }
      let dernierId = curseur.phase === "undated" ? curseur.id : null;
      let epuise = false;
      let balayages = 0;
      while (orders.length < TAILLE_PAGE_COMMANDES_CLIENT && balayages < 40) {
        balayages += 1;
        let requete = db
          .collection("commandes")
          .where("userId", "==", uid)
          .orderBy(FieldPath.documentId())
          .limit(TAILLE_PAGE_COMMANDES_CLIENT);
        if (dernierId) requete = requete.startAfter(dernierId);
        const snapshot = await requete.get();
        if (snapshot.empty) {
          epuise = true;
          break;
        }
        for (const docSnap of snapshot.docs) {
          dernierId = docSnap.id;
          if (champDatePresent(docSnap.data())) continue;
          ajouter(docSnap);
          if (orders.length >= TAILLE_PAGE_COMMANDES_CLIENT) break;
        }
        if (orders.length >= TAILLE_PAGE_COMMANDES_CLIENT) break;
        if (snapshot.size < TAILLE_PAGE_COMMANDES_CLIENT) {
          epuise = true;
          break;
        }
      }
      if (!epuise && dernierId) {
        nextCursor = encoderCurseurCommandesClient({
          phase: "undated",
          id: dernierId,
        });
      }
    }

    return { orders, nextCursor };
  }

  async function pageCommandesClientSecours(uid, curseur) {
    if (curseur.id && (await refuserCurseurEtranger(uid, curseur.id)))
      return { erreur: 400 };
    const documents = [];
    let dernierId = null;
    for (let balayage = 0; balayage < 200; balayage += 1) {
      let requete = db
        .collection("commandes")
        .where("userId", "==", uid)
        .orderBy(FieldPath.documentId())
        .limit(TAILLE_PAGE_COMMANDES_CLIENT);
      if (dernierId) requete = requete.startAfter(dernierId);
      const snapshot = await requete.get();
      if (snapshot.empty) break;
      documents.push(...snapshot.docs);
      dernierId = snapshot.docs[snapshot.docs.length - 1].id;
      if (snapshot.size < TAILLE_PAGE_COMMANDES_CLIENT) break;
      if (balayage === 199) {
        const error = new Error("Trop de commandes pour le parcours de secours");
        throw error;
      }
    }

    const avecDate = documents.filter((docSnap) =>
      champDatePresent(docSnap.data()),
    );
    const sansDate = documents.filter(
      (docSnap) => !champDatePresent(docSnap.data()),
    );
    avecDate.sort(comparerDatesCommandes);
    sansDate.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    const tries = avecDate.concat(sansDate);

    let debut = 0;
    if (curseur.id) {
      const index = tries.findIndex((docSnap) => docSnap.id === curseur.id);
      if (index >= 0) {
        debut = index + 1;
      } else if (
        curseur.phase === "dated" &&
        curseur.createdAt &&
        curseur.createdAt.kind !== "opaque"
      ) {
        const fictif = {
          id: curseur.id,
          get(champ) {
            if (champ !== "createdAt") return undefined;
            return valeurCurseurDate(curseur.createdAt);
          },
        };
        debut = tries.findIndex(
          (docSnap) => comparerDatesCommandes(fictif, docSnap) < 0,
        );
        if (debut < 0) debut = tries.length;
      }
    }

    const page = tries.slice(debut, debut + TAILLE_PAGE_COMMANDES_CLIENT);
    const orders = [];
    const dejaVus = new Set();
    for (const docSnap of page) {
      if (dejaVus.has(docSnap.id)) continue;
      const ligne = formaterCommandeClient(docSnap, uid);
      if (!ligne) continue;
      dejaVus.add(ligne.id);
      orders.push(ligne);
    }
    let nextCursor = null;
    if (debut + page.length < tries.length && page.length > 0) {
      const dernier = page[page.length - 1];
      nextCursor = champDatePresent(dernier.data())
        ? encoderCurseurCommandesClient({
            phase: "dated",
            id: dernier.id,
            createdAt: decrireDateCurseur(dernier.get("createdAt")) || {
              kind: "opaque",
            },
          })
        : encoderCurseurCommandesClient({ phase: "undated", id: dernier.id });
    }
    return { orders, nextCursor };
  }

  router.get("/admin/users/:uid/orders", requireAdmin, async (req, res) => {
    try {
      if (!db) {
        return res.status(503).json({ error: "Firestore indisponible" });
      }

      const uid = identifiantClientAdmin(req.params.uid);
      if (!uid) {
        return res.status(400).json({ error: "Identifiant client invalide" });
      }

      const curseur = decoderCurseurCommandesClient(req.query.cursor);
      if (req.query.cursor && !curseur) {
        return res.status(400).json({ error: "Curseur de pagination invalide" });
      }

      let page;
      try {
        page = await pageCommandesClientTriee(uid, curseur);
      } catch (error) {
        if (requeteRefuseeFauteIndex(error)) throw error;
        console.error(
          "Tri des commandes client indisponible, parcours de secours:",
          error,
        );
        page = await pageCommandesClientSecours(uid, curseur);
      }
      if (page.erreur) {
        return res
          .status(page.erreur)
          .json({ error: "Curseur de pagination invalide" });
      }

      return res.json({
        success: true,
        userId: uid,
        orders: page.orders,
        count: page.orders.length,
        nextCursor: page.nextCursor,
      });
    } catch (error) {
      console.error("Erreur commandes client admin:", error);
      return res
        .status(500)
        .json({ error: "Impossible de récupérer les commandes du client" });
    }
  });

  router.get(
    "/admin/users/:uid/commercial-summary",
    requireAdmin,
    async (req, res) => {
      try {
        const uid = identifiantClientAdmin(req.params.uid);
        if (!uid) {
          return res.status(400).json({ error: "Identifiant client invalide" });
        }

        if (!db) {
          return res.status(503).json({ error: "Firestore indisponible" });
        }

        const commandesClient = db
          .collection("commandes")
          .where("userId", "==", uid);

        const [
          totalAgg,
          payeesAgg,
          expedieesAgg,
          livreesAgg,
          annuleesAgg,
          enAttenteAgg,
          caAgg,
        ] = await Promise.all([
          commandesClient.count().get(),
          commandesClient.where("statut", "==", "payée").count().get(),
          commandesClient.where("statut", "==", "expédiée").count().get(),
          commandesClient.where("statut", "==", "livrée").count().get(),
          commandesClient.where("statut", "==", "annulée").count().get(),
          commandesClient
            .where("statut", "not-in", [
              "payée",
              "expédiée",
              "livrée",
              "annulée",
            ])
            .count()
            .get(),
          commandesClient
            .where("statut", "in", STATUTS_CHIFFRE_AFFAIRES)
            .aggregate({
              totalCA: AggregateField.sum("montantRecalcule"),
            })
            .get(),
        ]);

        return res.json({
          success: true,
          userId: uid,
          summary: {
            chiffreAffaires: chiffreAffairesDepuisCumulCentimes(
              caAgg.data().totalCA,
            ),
            commandesPayees: payeesAgg.data().count,
            commandesExpediees: expedieesAgg.data().count,
            commandesLivrees: livreesAgg.data().count,
            commandesAnnulees: annuleesAgg.data().count,
            commandesEnAttente: enAttenteAgg.data().count,
            totalCommandes: totalAgg.data().count,
          },
        });
      } catch (error) {
        console.error("Erreur résumé commercial client admin:", error);
        return res.status(500).json({
          error: "Impossible de charger le résumé commercial du client",
        });
      }
    },
  );

  return router;
}

module.exports = { creerRouteurAdminClientOrders };
