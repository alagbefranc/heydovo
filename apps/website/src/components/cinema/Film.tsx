"use client";

import { useEffect, useRef, type ReactNode } from "react";
import { mountFilm } from "./playback";
import "./film.css";

const copy = {
  en: {
    skip: "Skip story",
    pause: "Pause",
    play: "Play",
    scroll: "Scroll to explore",
    example: "See an example order",
    chapter: "Chapter",
    story: "Your neighbourhood, one text away.",
    shots: [
      [
        "Your neighbourhood,",
        "one text away.",
        "Groceries from your local shop. A plumber for a leaky sink. Text Hey Dovo for both.",
      ],
      [
        "The first",
        "text.",
        "“Hey Dovo, can I get bread and oranges tonight?” Send your list in English or French.",
      ],
      [
        "Just around",
        "the corner.",
        "Dovo checks the shops in your neighbourhood for what’s on your list.",
      ],
      [
        "One clear",
        "price.",
        "See the items, the $2.50 service fee, delivery and tax in one message.",
      ],
      [
        "On the",
        "way.",
        "Say yes and enter your PIN on the secure page. The shop gets your order.",
      ],
      [
        "A whole",
        "neighbourhood.",
        "Next time the kitchen tap leaks, text the same number to book a plumber.",
      ],
    ],
  },
  fr: {
    skip: "Passer",
    pause: "Pause",
    play: "Lecture",
    scroll: "Faire défiler",
    example: "Voir une commande",
    chapter: "Chapitre",
    story: "Votre quartier, à un texto près.",
    shots: [
      [
        "Votre quartier,",
        "à un texto près.",
        "Les courses du jour. Un plombier pour une fuite. Un texto à Hey Dovo suffit.",
      ],
      [
        "Le premier",
        "texto.",
        "« Dovo, du pain et des oranges pour ce soir, c’est possible ? » Écrivez en français ou en anglais.",
      ],
      [
        "Tout près de",
        "chez vous.",
        "Dovo cherche les produits de votre liste dans les commerces du quartier.",
      ],
      [
        "Le prix",
        "au complet.",
        "Un seul message détaille les articles, les frais de service de 2,50 $, la livraison et les taxes.",
      ],
      [
        "C’est",
        "parti.",
        "Confirmez et entrez votre NIP sur la page sécurisée. Le commerce reçoit votre commande.",
      ],
      [
        "Tout un",
        "quartier.",
        "Le robinet fuit ? Textez le même numéro pour réserver un plombier.",
      ],
    ],
  },
} as const;

export function Film({ lang }: { lang: keyof typeof copy }): ReactNode {
  const root = useRef<HTMLDivElement>(null);
  const t = copy[lang];
  useEffect(() => {
    return root.current ? mountFilm(root.current, t.play, t.pause) : undefined;
  }, [t]);
  return (
    <div className="d-film" ref={root}>
      <section className="d-track" aria-label={t.story}>
        <div className="d-stage">
          <div className="d-picture" aria-hidden="true">
            <canvas className="d-screen" width="1280" height="720" />
            <div className="d-loop">
              <video playsInline muted preload="none" />
              <video playsInline muted preload="none" />
              <canvas className="d-vision" />
            </div>
          </div>
          {t.shots.map(([lead, echo, line]) => (
            <div className="d-shot" key={lead}>
              <p>
                {line}
                {lead === t.shots[0][0] && (
                  <a className="d-example" href="#cinema-example">
                    {t.example} ↓
                  </a>
                )}
              </p>
              <div className="d-window">
                <div className="d-title">
                  {lead.split(" ").map((w) => (
                    <span key={w}>{w} </span>
                  ))}
                  <em>{echo}</em>
                </div>
              </div>
            </div>
          ))}
          <div className="d-controls">
            <button className="d-toggle" type="button">
              {t.pause}
            </button>
            <a href="#hero-title">{t.skip} ↓</a>
          </div>

          <button className="d-scroll" type="button">
            {t.scroll} ↓
          </button>
          <div className="d-rail">
            {t.shots.slice(1).map(([lead, echo], i) => (
              <button
                key={lead}
                type="button"
                aria-label={t.chapter + " " + String(i + 1) + " · " + lead + " " + echo}
              >
                0{i + 1}
              </button>
            ))}
          </div>
        </div>
      </section>
      <div className="d-foliage" aria-hidden="true">
        <div />
        <div />
      </div>
    </div>
  );
}
