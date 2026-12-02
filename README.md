# Retouche PDF

Petit outil web pour **modifier le texte d'un PDF** directement dans le navigateur, sans rien installer.

## Utilisation

Ouvrir `index.html` dans un navigateur (connexion Internet nécessaire pour charger les bibliothèques), puis :

1. **Ouvrir un PDF** avec le bouton, ou le glisser sur la page.
2. **Cliquer sur un paragraphe** pour le réécrire : le texte revient à la ligne tout seul et la suite de la page se décale.
   - Entrée = nouvelle ligne · Ctrl+Entrée ou clic ailleurs = valider · Échap = annuler
3. Dans la liste à droite : changer la police, la taille, le gras, l'italique, la couleur ; effacer ou rétablir un paragraphe.
4. **Enregistrer le PDF** (ou Ctrl+S) : le fichier est enregistré sous `nom_modifie.pdf`.

## Fonctionnement

- [pdf.js](https://mozilla.github.io/pdf.js/) affiche les pages et extrait le texte, regroupé ensuite en lignes puis en paragraphes.
- [pdf-lib](https://pdf-lib.js.org/) crée le nouveau PDF : l'ancien texte est recouvert d'un rectangle de la couleur du fond, et le nouveau texte est écrit par-dessus.
- [fontkit](https://github.com/foliojs/fontkit) permet d'utiliser une police importée (.ttf, .otf).

## Limites

- Les PDF scannés (images) n'ont pas de texte : il faut d'abord un OCR.
- L'ancien texte reste dans le fichier, seulement caché (il peut encore être sélectionné ou copié).
- Les caractères absents de la police choisie sont remplacés par « ? ».
