import React from 'react';

const EXAMPLE_PROMPTS = [
  { text: 'Crie um site institucional para uma imobiliária' },
  { text: 'Crie um app de lista de tarefas em React com Tailwind' },
  { text: 'Crie um blog simples usando Astro' },
  { text: 'Crie uma landing page com formulário de contato' },
  { text: 'Crie um dashboard de vendas com gráficos' },
  { text: 'Crie um jogo da velha em HTML, CSS e JS puro' },
];

export function ExamplePrompts(sendMessage?: { (event: React.UIEvent, messageInput?: string): void | undefined }) {
  return (
    <div id="examples" className="relative flex flex-col gap-9 w-full max-w-3xl mx-auto flex justify-center mt-6">
      <div
        className="flex gap-2 overflow-x-auto snap-x px-4 pb-2 [scrollbar-width:none] sm:flex-wrap sm:justify-center sm:overflow-x-visible sm:px-0 sm:pb-0"
        style={{
          animation: '.25s ease-out 0s 1 _fade-and-move-in_g2ptj_1 forwards',
        }}
      >
        {EXAMPLE_PROMPTS.map((examplePrompt, index: number) => {
          return (
            <button
              key={index}
              onClick={(event) => {
                sendMessage?.(event, examplePrompt.text);
              }}
              className="shrink-0 snap-start whitespace-nowrap sm:shrink sm:whitespace-normal border border-bolt-elements-borderColor rounded-full bg-bolt-elements-background-depth-2 hover:bg-bolt-elements-background-depth-3 text-bolt-elements-textSecondary hover:text-bolt-elements-textPrimary px-3 py-1.5 text-xs transition-theme"
            >
              {examplePrompt.text}
            </button>
          );
        })}
      </div>
    </div>
  );
}
