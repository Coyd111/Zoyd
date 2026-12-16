import React from 'react';

/** Lien d'evitement commun aux pages publiques. */
export const SkipLink: React.FC = () => (
  <a
    href="#contenu-principal"
    className="sr-only focus:not-sr-only focus:fixed focus:left-4 focus:top-4 focus:z-[100] focus:inline-flex focus:min-h-[44px] focus:items-center focus:bg-zoyd-yellow focus:px-4 focus:py-3 focus:text-black focus:outline focus:outline-2 focus:outline-offset-2 focus:outline-white"
  >
    Aller au contenu principal
  </a>
);
