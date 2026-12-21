/*
 * Pause des formulaires pendant le transfert vers la plateforme de communication du GIP FCIP.
 * Chargé en tête de v2/index.html et v2/syren.html. Le formulaire de dépôt est remplacé par un
 * message « En cours de maintenance » ; restent ouverts : l'espace administrateur (?admin, #admin),
 * les liens personnels des demandeurs (suivi, validation, modification, attestation) et le
 * tableau d'avancement (?tableau). Pour rouvrir les formulaires : MAINTENANCE = false.
 */
(function () {
  var MAINTENANCE = true;
  if (!MAINTENANCE) return;
  var adresse = location.search + location.hash;
  var page = /syren\.html$/i.test(location.pathname) ? 'syren' : 'index';
  var ouvert = /[?&#]admin\b/.test(adresse) ||
    (page === 'index' && /(^|[?&#])(valider|modifier|id|suivi|attestation|mise-a-jour)=|[?&#]tableau\b/.test(adresse));
  if (ouvert) return;

  var integre = /[?&#]formulaire\b/.test(adresse) || window.parent !== window;
  var style = document.createElement('style');
  style.textContent = 'body > *:not(#maintenance-synthesia){display:none !important}' +
    'html,body{height:auto !important;min-height:0 !important;overflow:visible !important;background:#fff !important}' +
    '#maintenance-synthesia{font-family:Marianne,Arial,Helvetica,sans-serif;color:#1C2541;max-width:640px;margin:' + (integre ? '16px' : '48px') + ' auto;padding:28px 30px;border:1px solid #E3E5F1;border-top:5px solid #F39200;border-radius:14px;line-height:1.55;box-sizing:border-box}' +
    '#maintenance-synthesia h1{margin:0 0 10px;font-size:22px;color:#154194}' +
    '#maintenance-synthesia p{margin:0 0 10px;font-size:15px}';
  document.head.appendChild(style);

  function afficher() {
    if (document.getElementById('maintenance-synthesia')) return;
    var b = document.createElement('div');
    b.id = 'maintenance-synthesia';
    b.setAttribute('role', 'status');
    var h = document.createElement('h1'); h.textContent = 'En cours de maintenance';
    var p1 = document.createElement('p');
    p1.textContent = 'Le formulaire de demande de vidéo Synthesia est momentanément fermé : il rejoint la plateforme de communication du GIP FCIP de l\u2019académie de Reims.';
    var p2 = document.createElement('p');
    p2.textContent = 'Il rouvrira très prochainement. Les demandes déjà déposées sont conservées et les liens de suivi reçus par courriel restent valables.';
    b.append(h, p1, p2);
    document.body.insertBefore(b, document.body.firstChild);
    if (window.parent !== window) {
      try { parent.postMessage({ type: 'synthesia-hauteur', hauteur: Math.ceil(b.getBoundingClientRect().height) + 40 }, '*'); } catch (e) {}
    }
  }
  if (document.body) afficher(); else document.addEventListener('DOMContentLoaded', afficher);
})();
