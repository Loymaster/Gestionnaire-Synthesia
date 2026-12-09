/*
 * Gestionnaire Synthesia v2 — stockage Supabase, avec la même interface que l'ancien stockage.js
 * (Google Sheets), pour que l'outil d'administration et le formulaire classique restent inchangés.
 *
 * Différences de fond :
 *  - un visiteur ne charge jamais la liste des demandes : il dépose, c'est tout ;
 *  - l'administrateur se connecte (mot de passe + double authentification), puis ouvre sa clé privée :
 *    les noms et adresses sont déchiffrés dans son navigateur uniquement ;
 *  - les courriels partent par le script Apps Script (compte GIP), qui vérifie la session administrateur.
 *
 * Dépendances chargées avant ce fichier : config.js, chiffrement.js, api.js, supabase-js (UMD).
 */
(function () {
  'use strict';
  var C = window.CONFIG_V2;
  var sb = null, clePrivee = null;
  var demandes = {};          // id → ligne brute (pour reconstituer l'identité lors d'une modification)
  var tickets = {};           // id → ticket tel que l'outil le manipule
  var parRef = {};            // ref → id

  var PT = { nouvelle: "oklch(0.42 0.01 250)", production: "#154194", validation: "oklch(0.44 0.11 70)", modif: "oklch(0.47 0.14 25)", maj: "#9a5a00", validee: "oklch(0.4 0.1 155)" };
  var POINT_EVENEMENT = { depot: "nouvelle", production: "production", livraison: "validation", relance: "validation", validation: "validee",
    modification: "modif", mise_a_jour: "maj", note: null, purge_pieces: null, anonymisation: null, phase: null, reprise: null };

  function client() {
    if (!sb) {
      sb = window.supabase.createClient(C.supabaseUrl, C.supabaseCle, {
        auth: { persistSession: true, storageKey: 'gestionnaire-synthesia-v2-admin', autoRefreshToken: true }
      });
    }
    return sb;
  }
  function signaler(message) {
    if (Stockage.onErreur) Stockage.onErreur(message);
    try { window.dispatchEvent(new CustomEvent('stockage-erreur', { detail: message })); } catch (e) {}
  }
  function verifier(r, quoi) {
    if (r.error) throw new Error((quoi ? quoi + ' : ' : '') + r.error.message);
    return r.data;
  }
  function p2(n) { return String(n).padStart(2, '0'); }
  function horodatage(iso) {
    var d = new Date(iso);
    if (isNaN(d)) return String(iso || '');
    return p2(d.getDate()) + '/' + p2(d.getMonth() + 1) + '/' + String(d.getFullYear()).slice(2) + ' · ' + p2(d.getHours()) + ':' + p2(d.getMinutes());
  }
  function poids(o) {
    if (!o && o !== 0) return '';
    return o < 1024 * 1024 ? Math.max(1, Math.round(o / 1024)) + ' ko' : (o / 1048576).toFixed(1).replace('.', ',') + ' Mo';
  }

  /* ------------------------------------------------------------------ connexion administrateur */

  /* Étape 1 : adresse et mot de passe. Renvoie l'étape suivante. */
  /* Durée d'une connexion administrateur : 6 heures après la saisie du mot de passe.
     Dans ce délai, recharger la page ou y revenir ne redemande rien ; au-delà, tout est redemandé. */
  var DUREE_SESSION = 6 * 3600 * 1000, CLE_DEBUT = 'gestionnaire-synthesia-v2-connexion';
  function debutSession() { try { return +localStorage.getItem(CLE_DEBUT) || 0; } catch (e) { return 0; } }
  function finSession() { var d = debutSession(); return d ? d + DUREE_SESSION : 0; }
  function sessionExpiree() { return Date.now() >= finSession(); }

  /* Arrivée par le lien « mot de passe oublié » reçu par courriel : la connexion commence maintenant.
     Le lien ne donne qu'une connexion partielle : la double authentification reste demandée. */
  var recuperation = /type=recovery/.test(location.hash || '');
  if (recuperation) { try { localStorage.setItem(CLE_DEBUT, String(Date.now())); } catch (e) {} }

  async function demanderReinitialisation(email) {
    email = String(email || '').trim();
    if (!/^[^\s@]+@[^\s@]+\.[a-z]{2,}$/i.test(email)) throw new Error("Saisissez d'abord votre adresse dans le champ « Adresse ».");
    var r = await client().auth.resetPasswordForEmail(email, { redirectTo: location.origin + location.pathname + '?admin' });
    if (r.error) throw new Error(/rate|limit/i.test(r.error.message) ? 'Trop de demandes récentes : réessayez dans une heure.' : r.error.message);
    return true;
  }
  /* Changement du mot de passe (connexion complète exigée : mot de passe ou lien + double authentification) */
  async function changerMotDePasse(nouveau) {
    if (String(nouveau || '').length < 12) throw new Error('Le mot de passe doit compter au moins 12 caractères.');
    var r = await client().auth.updateUser({ password: nouveau });
    if (r.error) {
      var m = r.error.message || '';
      throw new Error(/same|different/i.test(m) ? "Le nouveau mot de passe doit être différent de l'ancien."
        : /weak|pwned|leaked/i.test(m) ? 'Mot de passe trop faible ou déjà apparu dans une fuite de données : choisissez-en un autre.'
        : /aal2|mfa/i.test(m) ? 'Validez d\'abord la double authentification.' : m);
    }
    recuperation = false;
    return true;
  }
  function enRecuperation() { return recuperation; }

  async function seConnecter(email, mdp) {
    var r = await client().auth.signInWithPassword({ email: String(email || '').trim(), password: mdp || '' });
    if (r.error) throw new Error(/invalid/i.test(r.error.message) ? 'Adresse ou mot de passe incorrect.' : r.error.message);
    try { localStorage.setItem(CLE_DEBUT, String(Date.now())); } catch (e) {}
    return etapeSuivante();
  }

  /* Session déjà ouverte dans ce navigateur (rechargement de la page, retour en arrière) */
  async function reprendreSession() {
    var s = await client().auth.getSession();
    if (!s.data || !s.data.session) return { etape: 'identifiants' };
    if (sessionExpiree()) { await deconnexion(); return { etape: 'identifiants', expiree: true }; }
    return etapeSuivante();
  }

  async function etapeSuivante() {
    var niv = verifier(await client().auth.mfa.getAuthenticatorAssuranceLevel());
    if (niv.currentLevel !== 'aal2') {
      var f = verifier(await client().auth.mfa.listFactors());
      var totp = (f.totp || []).filter(function (x) { return x.status === 'verified'; })[0];
      if (totp) return { etape: 'code', facteur: totp.id };
      return { etape: 'enrolement' };
    }
    if (!(await estAdmin())) { await deconnexion(); throw new Error("Ce compte n'a pas les droits d'administration."); }
    if (!clePrivee) await chargerCleMemorisee();
    if (!clePrivee) return { etape: 'cle' };
    return { etape: 'pret' };
  }

  async function estAdmin() {
    var u = verifier(await client().auth.getUser());
    var r = await client().from('administrateurs').select('user_id').eq('user_id', u.user.id);
    return !r.error && r.data && r.data.length > 0;
  }

  /* Première connexion : création de la double authentification (application d'authentification) */
  async function enrolerDoubleAuth() {
    var anciens = verifier(await client().auth.mfa.listFactors());
    for (var i = 0; i < (anciens.all || []).length; i++) {
      if (anciens.all[i].status !== 'verified') await client().auth.mfa.unenroll({ factorId: anciens.all[i].id });
    }
    var d = verifier(await client().auth.mfa.enroll({ factorType: 'totp', friendlyName: 'Gestionnaire Synthesia ' + new Date().toISOString().slice(0, 10) }));
    return { facteur: d.id, qr: d.totp.qr_code, secret: d.totp.secret };
  }

  async function verifierCode(facteur, code) {
    var r = await client().auth.mfa.challengeAndVerify({ factorId: facteur, code: String(code || '').replace(/\s+/g, '') });
    if (r.error) throw new Error(/invalid|expired/i.test(r.error.message) ? 'Code incorrect ou expiré.' : r.error.message);
    return etapeSuivante();
  }

  /* Ouverture de la clé privée. Par défaut elle reste en mémoire de l'onglet ; sur demande,
     elle est mémorisée dans ce navigateur (voir plus bas). */
  async function ouvrirCle(texteFichier, phrase, memoriser) {
    var o = await window.Chiffrement.ouvrirClePrivee(texteFichier, phrase);
    if (o.empreinte !== C.empreinte) throw new Error("Ce fichier ne correspond pas à la clé du site (empreinte " + o.empreinte + ", attendue " + C.empreinte + ").");
    clePrivee = o.cle;
    if (memoriser) { try { await memoriserCle(o.cle, o.empreinte); } catch (e) { console.warn('mémorisation de la clé impossible', e); } }
    return { etape: 'pret', empreinte: o.empreinte };
  }

  /* ---- Clé mémorisée sur cet appareil ----
     La clé est rangée dans la base locale du navigateur (IndexedDB) sous forme d'objet CryptoKey
     NON EXPORTABLE : le navigateur peut s'en servir pour déchiffrer, mais aucun script ne peut en
     lire le contenu ni la copier ailleurs. Elle ne sert qu'après le mot de passe et la double
     authentification (sans elles, aucune donnée chiffrée n'est accessible). « Oublier » l'efface. */
  var BASE_LOCALE = 'gestionnaire-synthesia-v2', MAGASIN = 'cles', CLE_LOCALE = 'admin';
  function baseLocale() {
    return new Promise(function (ok, ko) {
      if (!window.indexedDB) return ko(new Error('stockage local indisponible'));
      var r = indexedDB.open(BASE_LOCALE, 1);
      r.onupgradeneeded = function () { r.result.createObjectStore(MAGASIN); };
      r.onsuccess = function () { ok(r.result); };
      r.onerror = function () { ko(r.error); };
    });
  }
  async function operationLocale(mode, action) {
    var db = await baseLocale();
    try {
      return await new Promise(function (ok, ko) {
        var tx = db.transaction(MAGASIN, mode), req = action(tx.objectStore(MAGASIN));
        tx.oncomplete = function () { ok(req && req.result); };
        tx.onerror = tx.onabort = function () { ko(tx.error); };
      });
    } finally { db.close(); }
  }
  async function memoriserCle(cle, empreinte) {
    if (cle.extractable) throw new Error('clé exportable : mémorisation refusée');
    await operationLocale('readwrite', function (m) { return m.put({ cle: cle, empreinte: empreinte, le: new Date().toISOString() }, CLE_LOCALE); });
  }
  async function lireCleMemorisee() {
    try { return await operationLocale('readonly', function (m) { return m.get(CLE_LOCALE); }) || null; } catch (e) { return null; }
  }
  /* Recharge la clé mémorisée si elle correspond à la clé du site et fonctionne réellement */
  async function chargerCleMemorisee() {
    var e = await lireCleMemorisee();
    if (!e || !e.cle || e.empreinte !== C.empreinte) return false;
    try {
      var essai = await window.Chiffrement.chiffrer({ essai: 1 }, C.clePublique);
      if ((await window.Chiffrement.dechiffrer(essai, e.cle)).essai !== 1) return false;
    } catch (x) { return false; }
    clePrivee = e.cle;
    return true;
  }
  async function cleMemorisee() {
    var e = await lireCleMemorisee();
    return e && e.empreinte === C.empreinte ? { le: e.le, empreinte: e.empreinte } : null;
  }
  async function oublierCle() {
    try { await operationLocale('readwrite', function (m) { return m.delete(CLE_LOCALE); }); } catch (e) {}
    return true;
  }

  async function deconnexion() {
    clePrivee = null; demandes = {}; tickets = {}; parRef = {};
    try { localStorage.removeItem(CLE_DEBUT); } catch (e) {}
    try { await client().auth.signOut(); } catch (e) {}
  }

  async function jeton() {
    var s = await client().auth.getSession();
    return s.data && s.data.session ? s.data.session.access_token : '';
  }

  /* ------------------------------------------------------------------ lecture (administrateur) */

  async function dechiffrer(texte) {
    if (!texte) return null;
    try { return await window.Chiffrement.dechiffrer(texte, clePrivee); } catch (e) { return { illisible: true }; }
  }

  function construireTicket(d, ident, versions, hist, pieces, urls) {
    var c = d.contenu || {};
    var syren = d.type === 'syren';
    var vs = versions.slice().sort(function (a, b) { return a.numero - b.numero; });
    var vval = vs.slice().reverse().filter(function (v) { return v.statut === 'validee' || v.statut === 'remplacee'; })[0] || null;
    var nomDemandeur = d.anonymise_le ? '(anonymisé)' : ident && ident.illisible ? '🔒 illisible' : (ident && ident.demandeur) || '';
    var t = Object.assign({}, c, {
      id: d.id, ref: d.ref, token: d.token, type: d.type, statut: d.statut, lien: d.lien || '',
      archive: !!d.archive, version: d.version, modifsUtilisees: d.modifs_utilisees,
      modifsRestantes: syren ? Math.max(0, 2 - d.modifs_utilisees) : null,
      titre: c.titre || c.sujet || '(sans titre)',
      publicVise: c.publicVise || '', duree: c.duree || '', urgence: c.urgence || 'Normal',
      demandeur: nomDemandeur,
      email: d.anonymise_le ? '' : (ident && ident.email) || '',
      identiteIllisible: !!(ident && ident.illisible),
      depose: d.depose_le, derniereValidation: d.derniere_validation_le,
      lienValide: vval ? (vval.lien || d.lien || '') : '',
      livreeLe: d.livree_le, echeance: d.echeance_suppression, relanceAutoLe: d.relance_auto_le,
      avertMoisLe: d.avert_mois_le, avertSemaineLe: d.avert_semaine_le, supprimeeLe: d.supprimee_le,
      contactRobot: !!d.contact_robot,
      piecesPurgees: d.pieces_purgees_le, anonymise: d.anonymise_le,
      accuse: d.accuse_envoye_le,
      versions: vs.map(function (v) { return { numero: v.numero, statut: v.statut, lien: v.lien, validee: v.valide_le, nom: v.validation && v.validation.nom, fonction: v.validation && v.validation.fonction }; }),
      pieces: pieces.map(function (p) {
        return { nom: p.nom, octets: p.taille, taille: poids(p.taille) + (p.version > 1 ? ' · v' + p.version : ''), chemin: p.chemin, version: p.version,
                 supprime: !!p.supprime_le, url: p.supprime_le ? '' : (urls[p.chemin] || ''), signee: true, type_mime: p.type_mime };
      }).concat((c.piecesDrive || []).map(function (p) { return typeof p === 'string' ? p : Object.assign({}, p, { drive: true }); })),
      historique: hist.map(function (h) {
        var k = POINT_EVENEMENT[h.evenement];
        return {
          qui: h.acteur === 'admin' ? 'Administrateur' : h.acteur === 'systeme' ? 'Système' : (nomDemandeur || 'Demandeur'),
          quand: horodatage(h.quand), iso: h.quand, texte: h.texte || '', evenement: h.evenement, version: h.version,
          point: k ? PT[k] : PT.nouvelle
        };
      }),
      validation: vval && vval.validation ? {
        nom: vval.validation.nom || '', fonction: vval.validation.fonction || '', signeLe: vval.validation.signe_le || vval.valide_le,
        engagements: vval.validation.declarations || [], version: vval.numero
      } : null
    });
    if (d.catalogue) t.catalogue = d.catalogue;
    if (!t.storyboard) t.storyboard = [];
    return t;
  }

  async function charger() {
    try {
      var s = await reprendreSession();
      if (s.etape !== 'pret') return { demandes: [], courriels: [], modeles: {}, source: 'verrouille' };
      var res = await Promise.all([
        client().from('demandes').select('*').order('depose_le', { ascending: false }),
        client().from('versions').select('*'),
        client().from('historique').select('*').order('quand'),
        client().from('pieces').select('*').order('ajoute_le'),
        client().from('courriels').select('*').order('envoye_le', { ascending: false }).limit(500),
        client().from('reglages').select('*')
      ]);
      var lignes = verifier(res[0], 'demandes'), vers = verifier(res[1]), hist = verifier(res[2]), pcs = verifier(res[3]), crs = verifier(res[4]), regl = verifier(res[5]);
      var reglage = function (cle) { var x = regl.filter(function (r) { return r.cle === cle; })[0]; return x ? x.valeur : null; };
      etatAuto = { actif: !!((reglage('automatisation') || {}).actif), cle: reglage('cle_robot') };

      var chemins = pcs.filter(function (p) { return !p.supprime_le; }).map(function (p) { return p.chemin; });
      var urls = {};
      if (chemins.length) {
        var su = await client().storage.from('pieces').createSignedUrls(chemins, 3600 * 8);
        (su.data || []).forEach(function (x) { if (x.signedUrl) urls[x.path] = x.signedUrl; });
      }
      var idents = await Promise.all(lignes.map(function (d) { return dechiffrer(d.identite_chiffree); }));
      demandes = {}; tickets = {}; parRef = {};
      var liste = lignes.map(function (d, i) {
        demandes[d.id] = d;
        var t = construireTicket(d, idents[i],
          vers.filter(function (v) { return v.demande_id === d.id; }),
          hist.filter(function (h) { return h.demande_id === d.id; }),
          pcs.filter(function (p) { return p.demande_id === d.id; }), urls);
        t._identite = idents[i];
        tickets[d.id] = t; parRef[d.ref] = d.id;
        return t;
      });
      var courriels = crs.map(function (c) {
        var t = tickets[c.demande_id] || {};
        return { id: 'c' + c.id, canal: 'E-mail envoyé', dest: c.modele === 'depot_admin' ? 'Administrateur' : (t.email || ''), objet: libelleModele(c.modele) + (t.ref ? ' · ' + t.ref : ''),
                 corps: c.resultat && c.resultat !== 'envoyé' ? 'Résultat : ' + c.resultat : '', ref: t.ref || '', envoye: c.envoye_le, expediteur: 'Script d\'envoi (compte GIP)', modele: c.modele, resultat: c.resultat || '' };
      });
      synchroniserContacts(lignes, idents);
      return { demandes: liste, courriels: courriels, modeles: reglage('modeles') || {}, source: 'api', automatisation: etatAuto };
    } catch (e) {
      signaler('Lecture impossible : ' + e.message);
      return { demandes: [], courriels: [], modeles: {}, source: 'erreur', erreur: e.message };
    }
  }

  function libelleModele(m) {
    return ({ depot_confirmation: 'Accusé de réception', attestation: 'Attestation de validation', modif_confirmation: 'Confirmation de modification',
      maj_confirmation: 'Confirmation de mise à jour', prise_en_charge: 'Prise en charge', pret_a_valider: 'Vidéo prête à valider', relance: 'Relance', libre: 'Message', avert_suppression: 'Avertissement avant suppression', video_supprimee: 'Vidéo supprimée',
      suppression_concepteur: 'Vidéo à supprimer (concepteur)', lien_remplace: 'Nouvelle version', jalon_relance: 'Relance (jalon)', jalon_avert_mois: 'Avertissement à un mois (jalon)',
      jalon_avert_semaine: 'Avertissement à une semaine (jalon)', jalon_suppression: 'Suppression (jalon)' })[m] || m;
  }

  /* ------------------------------------------------------------------ écriture (administrateur) */

  var COLONNES = ['statut', 'lien', 'archive', 'catalogue', 'relance_auto_le'];
  var IGNORES = ['_evenement', 'id', 'ref', 'token', 'type', 'historique', 'pieces', 'validation', 'versions', 'depose', 'demandeur', 'email', '_identite',
    'modifsUtilisees', 'modifsRestantes', 'derniereValidation', 'piecesPurgees', 'anonymise', 'accuse', 'identiteIllisible', 'version'];

  function evenementPour(patch, avant) {
    if (patch._evenement) return patch._evenement;
    if (patch.statut && patch.statut !== avant.statut) {
      if (patch.statut === 'production' && ['nouvelle', 'modif', 'maj'].indexOf(avant.statut) >= 0) return 'production';
      if (patch.statut === 'validation' && ['production', 'modif', 'maj', 'nouvelle'].indexOf(avant.statut) >= 0) return 'livraison';
      return 'phase';
    }
    return 'note';
  }

  async function majDemande(id, ref, patch, entree, courriels) {
    id = id || parRef[ref];
    var avant = demandes[id];
    if (!avant) throw new Error('demande introuvable');
    patch = patch || {};
    var maj = {}, contenu = null;
    Object.keys(patch).forEach(function (k) {
      if (COLONNES.indexOf(k) >= 0) maj[k] = patch[k];
      else if (IGNORES.indexOf(k) < 0) { contenu = contenu || Object.assign({}, avant.contenu || {}); contenu[k] = patch[k]; }
    });
    if (contenu) maj.contenu = contenu;
    if ('lien' in maj && maj.lien === '') maj.lien = null;
    if (patch.statut === 'validee' && avant.statut !== 'validee') maj.derniere_validation_le = new Date().toISOString();

    /* Correction de l'identité par l'administrateur : nouveau chiffrement avec la clé publique */
    if ('email' in patch || 'demandeur' in patch) {
      var ident = Object.assign({}, tickets[id] && tickets[id]._identite && !tickets[id]._identite.illisible ? tickets[id]._identite : {});
      if ('email' in patch) ident.email = patch.email;
      if ('demandeur' in patch) ident.demandeur = patch.demandeur;
      maj.identite_chiffree = await window.ApiV2.chiffrer({ demandeur: ident.demandeur || '', email: ident.email || '' });
      if (tickets[id]) tickets[id]._identite = ident;
    }

    if (Object.keys(maj).length) {
      var r = await client().from('demandes').update(maj).eq('id', id).select();
      var lignes = verifier(r, 'enregistrement');
      if (!lignes.length) throw new Error("la base a refusé la modification (droits d'administration ?)");
      demandes[id] = lignes[0];
      if ('lien' in maj && maj.lien) {
        verifier(await client().from('versions').update({ lien: maj.lien }).eq('demande_id', id).eq('numero', lignes[0].version), 'version');
      }
    }
    if (entree && entree.texte) {
      verifier(await client().from('historique').insert({ demande_id: id, acteur: 'admin', evenement: evenementPour(patch, avant), texte: String(entree.texte).slice(0, 10000), version: (demandes[id] || avant).version }), 'historique');
    }
    (courriels || []).forEach(function (c) { expedier(c); });
    return { ok: true };
  }

  async function supprimerDemande(id, ref) {
    id = id || parRef[ref];
    var pcs = verifier(await client().from('pieces').select('chemin').eq('demande_id', id).is('supprime_le', null));
    if (pcs.length) verifier(await client().storage.from('pieces').remove(pcs.map(function (p) { return p.chemin; })), 'suppression des fichiers');
    verifier(await client().from('courriels').delete().eq('demande_id', id));
    verifier(await client().from('demandes').delete().eq('id', id), 'suppression');
    delete demandes[id]; delete tickets[id];
    return { ok: true };
  }

  /* Suppression anticipée des pièces jointes d'une demande */
  async function purgerPieces(id) {
    var pcs = verifier(await client().from('pieces').select('chemin').eq('demande_id', id).is('supprime_le', null));
    if (!pcs.length) return 0;
    var chemins = pcs.map(function (p) { return p.chemin; });
    verifier(await client().storage.from('pieces').remove(chemins), 'suppression des fichiers');
    return verifier(await client().rpc('admin_pieces_supprimees', { p_chemins: chemins }), 'journal de suppression');
  }

  var minuteurs = {};
  function pousser(collection, valeur) {
    if (collection !== 'modeles') return;     // le journal des courriels est tenu par la base
    clearTimeout(minuteurs[collection]);
    minuteurs[collection] = setTimeout(async function () {
      var r = await client().from('reglages').upsert({ cle: 'modeles', valeur: valeur, maj_le: new Date().toISOString() });
      if (r.error) signaler('Enregistrement des modèles impossible : ' + r.error.message);
    }, 600);
  }

  /* Courriel composé par l'administrateur (modèle personnalisé) : expédié par le script, qui vérifie la session */
  async function expedier(c) {
    if (!c || !c.dest || c.dest === '@admin') return;
    var id = parRef[c.ref];
    if (!id) { signaler("Courriel non envoyé : demande " + (c.ref || '?') + " introuvable."); return; }
    var r = await window.ApiV2.courriel({ action: 'admin', jwt: await jeton(), id: id, destinataire: c.dest, nom: (tickets[id] || {}).demandeur || '',
      modele: c.modele || 'libre', objet: c.objet, corps: c.corps });
    if (!r || !r.ok) signaler('Courriel non envoyé à ' + c.dest + ' : ' + ((r && r.erreur) || 'erreur inconnue'));
    return r;
  }

  /* Reprise de données (migration depuis l'ancien outil) : identités chiffrées ici, avant l'envoi */
  async function importerDemande(t) {
    var d = verifier(await client().rpc('admin_importer_demande', { p: t }), 'import ' + (t.ref || ''));
    return d;
  }

  /* ------------------------------------------------------------------ public */

  /* Dépôt du formulaire classique : identité chiffrée, pièces envoyées une à une, accusé de réception */
  async function deposer(demande, courriels) {
    var contenu = {};
    Object.keys(demande).forEach(function (k) {
      if (['demandeur', 'email', 'fichiers', 'cle', 'prefixe'].indexOf(k) < 0) contenu[k] = demande[k];
    });
    contenu.documents = (demande.fichiers || []).map(function (f) { return f.nom; });
    var r = await window.ApiV2.deposer(demande.cle, 'classique', { demandeur: demande.demandeur, email: demande.email }, contenu);
    var echecs = [];
    for (var i = 0; i < (demande.fichiers || []).length; i++) {
      var f = demande.fichiers[i];
      try {
        var octets = Uint8Array.from(atob(f.donnees || ''), function (ch) { return ch.charCodeAt(0); });
        var blob = new File([octets], f.nom, { type: f.type || 'application/octet-stream' });
        if (!r.deja) await window.ApiV2.envoyerFichier(r.id, r.token, blob, i);
      } catch (e) { echecs.push(f.nom + ' (' + e.message + ')'); }
    }
    var accuse = { ok: true };
    if (!r.deja && (courriels || []).length) {
      accuse = await window.ApiV2.courriel({ action: 'depot', token: r.token, email: demande.email, nom: demande.demandeur });
    }
    if (!r.deja) await window.ApiV2.contactRobot(r.token, demande.email, demande.demandeur);
    return { ok: true, ref: r.ref, token: r.token, deja: r.deja, echecs: echecs, accuse: accuse && accuse.ok };
  }

  async function lireTableau() {
    var l = await window.ApiV2.tableau();
    return (l || []).map(function (d) {
      return { ref: d.ref + (d.version > 1 ? ' v' + d.version : ''), titre: d.titre, demandeur: '', publicVise: d.public_vise || '', duree: d.duree || '',
               statut: d.statut, depose: d.depose_le, urgence: d.urgence || '', type: d.type };
    });
  }

  async function lireModelesPublic() {
    var r = await window.ApiV2.reglagesPublics();
    var m = {};
    if (r && Array.isArray(r.declarations)) m.__declarations = r.declarations;
    if (r && r.reglages) m.__reglages = r.reglages;
    return m;
  }

  async function tester() {
    try {
      var n = (await window.ApiV2.tableau() || []).length;
      var s = await reprendreSession();
      return { ok: true, message: 'Supabase répond : ' + n + ' demande(s) visibles dans le tableau public. Session : ' + (s.etape === 'pret' ? 'administrateur, double authentification, clé ouverte.' : 'étape « ' + s.etape + ' ».') };
    } catch (e) { return { ok: false, message: 'Échec : ' + e.message }; }
  }

  /* ------------------------------------------------------------------ envois automatiques */

  var etatAuto = { actif: false, cle: null };
  var STATUTS_ACTIFS = ['nouvelle', 'production', 'validation', 'modif', 'maj'];

  function empreinteContact(texte) {
    try { return JSON.parse(atob(texte)).e; } catch (e) { return null; }
  }

  /* L'adresse chiffrée pour le script est (re)créée ici, dans le navigateur de l'administrateur qui l'a déchiffrée :
     demandes reprises de l'ancien outil, demandes déposées avant la clé du script, ou clé du script remplacée. */
  async function synchroniserContacts(lignes, idents) {
    var cle = etatAuto.cle;
    if (!cle || !cle.publique) return 0;
    var n = 0;
    for (var i = 0; i < lignes.length; i++) {
      var d = lignes[i], ident = idents[i];
      if (STATUTS_ACTIFS.indexOf(d.statut) < 0 || !ident || ident.illisible || !ident.email) continue;
      if (d.contact_robot && empreinteContact(d.contact_robot) === cle.empreinte) continue;
      try {
        var c = await window.Chiffrement.chiffrerRobot({ email: ident.email, nom: ident.demandeur || '' }, cle.publique);
        var r = await client().from('demandes').update({ contact_robot: c }).eq('id', d.id);
        if (!r.error) { n++; d.contact_robot = c; if (tickets[d.id]) tickets[d.id].contactRobot = true; }
      } catch (e) {}
    }
    if (n && Stockage.onContacts) Stockage.onContacts(n);
    return n;
  }

  /* Nouvelle clé du script + nouveau jeton. La clé privée et le jeton ne sont montrés qu'une fois, pour le script. */
  async function creerCleScript() {
    var cle = await window.Chiffrement.genererCleRobot();
    var a = new Uint8Array(32); window.crypto.getRandomValues(a);
    var jeton = Array.from(a, function (x) { return x.toString(16).padStart(2, '0'); }).join('');
    verifier(await client().rpc('admin_definir_jeton_script', { p_jeton: jeton }), 'jeton du script');
    verifier(await client().from('reglages').upsert({ cle: 'cle_robot', valeur: { publique: cle.publique, empreinte: cle.empreinte, creee_le: new Date().toISOString() }, maj_le: new Date().toISOString() }), 'clé du script');
    etatAuto.cle = { publique: cle.publique, empreinte: cle.empreinte };
    return { empreinte: cle.empreinte, privee: cle.privee, jeton: jeton };
  }

  async function definirAutomatisation(actif) {
    verifier(await client().from('reglages').upsert({ cle: 'automatisation', valeur: { actif: !!actif, maj_le: new Date().toISOString() }, maj_le: new Date().toISOString() }), 'automatisation');
    etatAuto.actif = !!actif;
    return etatAuto.actif;
  }

  async function prolonger(id, dateIso) {
    return verifier(await client().rpc('admin_prolonger', { p_id: id, p_echeance: dateIso }), 'prolongation');
  }

  async function jalonFait(id, jalon) {
    return verifier(await client().rpc('admin_jalon_fait', { p_id: id, p_jalon: jalon }), 'jalon');
  }

  var Stockage = {
    onErreur: null,
    apiConfiguree: function () { return true; },
    adresseApi: function () { return C.supabaseUrl + ' (Supabase, Union européenne)'; },
    config: function () { return {}; }, ecrireConfig: function () {},
    /* connexion */
    seConnecter: seConnecter, reprendreSession: reprendreSession, demanderReinitialisation: demanderReinitialisation, changerMotDePasse: changerMotDePasse, enRecuperation: enRecuperation, finSession: finSession, sessionExpiree: sessionExpiree, cleMemorisee: cleMemorisee, oublierCle: oublierCle, enrolerDoubleAuth: enrolerDoubleAuth,
    verifierCode: verifierCode, ouvrirCle: ouvrirCle, deconnexion: deconnexion, cleOuverte: function () { return !!clePrivee; },
    /* administrateur */
    charger: charger, majDemande: majDemande,
    creerCleScript: creerCleScript, definirAutomatisation: definirAutomatisation, prolonger: prolonger, jalonFait: jalonFait,
    automatisation: function () { return etatAuto; }, supprimerDemande: supprimerDemande, purgerPieces: purgerPieces,
    pousser: pousser, expedier: expedier, tester: tester, importerDemande: importerDemande,
    remplacerDemandes: async function () { throw new Error("Le remplacement global de la base n'existe plus en v2 : utilisez la reprise des demandes."); },
    client: client,
    /* public */
    deposer: deposer, lireTableau: lireTableau, lireModelesPublic: lireModelesPublic,
    lireSuivi: async function () { return null; },
    retour: async function () { throw new Error('La validation se fait désormais sur la page de suivi.'); }
  };
  window.Stockage = Stockage;
})();
