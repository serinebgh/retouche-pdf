# Retouche PDF

Outil web pour **modifier le texte d'un PDF** directement dans le navigateur, sans installation ni serveur :
le fichier ne quitte jamais l'ordinateur.

## Fonctionnalités

- Modification d'un paragraphe en cliquant dessus, avec retour à la ligne automatique
- Décalage du texte situé en dessous quand un paragraphe gagne ou perd des lignes
- Détection de l'alignement (gauche, centré, droite, justifié) et des alinéas
- Changement de police, de taille, de gras, d'italique et de couleur, paragraphe par paragraphe ou sur tout le document
- Import de polices personnelles (.ttf, .otf)
- Recherche dans le texte et filtre des paragraphes modifiés
- Export en PDF (Ctrl+S)

## Lancer le projet

Le projet n'a aucune dépendance à installer. Les bibliothèques sont chargées depuis un CDN,
une connexion Internet est donc nécessaire.

Le plus simple est de servir le dossier avec un petit serveur local :

```bash
python -m http.server 8000
```

puis d'ouvrir <http://localhost:8000>.

## Utilisation

1. **Ouvrir un PDF** avec le bouton, ou le glisser sur la page.
2. **Cliquer sur un paragraphe** pour le réécrire.
   - Entrée : nouvelle ligne
   - Ctrl+Entrée ou clic ailleurs : valider
   - Échap : annuler
3. Ajuster le style dans le panneau de droite si besoin.
4. **Enregistrer le PDF** : le fichier est téléchargé sous le nom `nom_modifie.pdf`.

## Structure

```
retouche-pdf/
├── index.html      Structure de la page
├── css/
│   └── style.css   Styles (thème clair et sombre, responsive)
└── js/
    └── app.js      Logique de l'application
```

## Fonctionnement

1. [pdf.js](https://mozilla.github.io/pdf.js/) affiche chaque page et fournit les morceaux de texte avec leur position.
2. Les morceaux sont regroupés en lignes, puis en paragraphes (même taille, même style, interligne régulier).
3. Les couleurs du texte et du fond sont lues sur le rendu de la page.
4. Un paragraphe modifié est recouvert d'un rectangle de la couleur du fond, puis réécrit par-dessus.
5. [pdf-lib](https://pdf-lib.js.org/) applique exactement la même mise en page dans le fichier exporté.
   [fontkit](https://github.com/foliojs/fontkit) permet d'y intégrer les polices importées.

## Limites

- Les PDF scannés (images) ne contiennent pas de texte : il faut d'abord passer par un OCR.
- L'ancien texte reste présent dans le fichier sous le rectangle : il est masqué, pas supprimé.
  L'outil ne convient donc pas pour caviarder des informations sensibles.
- Les caractères absents de la police choisie sont remplacés par « ? ».
- Le texte en rotation ou sur un fond non uni n'est pas pris en charge.
