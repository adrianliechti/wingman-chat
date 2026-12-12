import { type Dispatch, useId } from "react";
import type { WizardAction } from "../AgentWizard";
import { StepHeader } from "../StepHeader";

interface IdentityStepProps {
  instructions: string;
  dispatch: Dispatch<WizardAction>;
  /** Show the name field here when there is no separate Type step that collects it. */
  showName?: boolean;
  name?: string;
  showValidation?: boolean;
}

export function IdentityStep({ instructions, dispatch, showName, name = "", showValidation }: IdentityStepProps) {
  const nameInputId = useId();
  const instructionsInputId = useId();
  const nameError = showName && showValidation && !name.trim() ? "Name is required" : "";

  return (
    <div className="space-y-4">
      <StepHeader
        title="Define your agent's identity"
        description="Shape your agent's behavior with instructions — think of them as the agent's soul. This is optional and can be updated anytime."
      />

      {showName && (
        <div>
          <label
            htmlFor={nameInputId}
            className="block text-sm font-medium text-neutral-700 dark:text-neutral-300 mb-1.5"
          >
            Name <span className="text-red-400">*</span>
          </label>
          <input
            id={nameInputId}
            type="text"
            value={name}
            onChange={(e) => dispatch({ type: "SET_NAME", value: e.target.value })}
            placeholder="My Agent"
            className={`w-full px-3 py-2.5 text-sm rounded-lg bg-white dark:bg-neutral-800/60 border ${
              nameError
                ? "border-red-400/70 dark:border-red-500/70 focus:ring-red-500/40"
                : "border-neutral-200 dark:border-neutral-700/70 focus:ring-neutral-400/40 dark:focus:ring-neutral-500/40"
            } focus:outline-none focus:ring-2 text-neutral-900 dark:text-neutral-100 placeholder:text-neutral-400 dark:placeholder:text-neutral-500 transition-colors`}
          />
          {nameError && <p className="mt-1 text-xs text-red-500">{nameError}</p>}
        </div>
      )}

      <div>
        <label
          htmlFor={instructionsInputId}
          className="block text-sm font-medium text-neutral-700 dark:text-neutral-300 mb-1.5"
        >
          Instructions
        </label>
        <textarea
          id={instructionsInputId}
          value={instructions}
          onChange={(e) => dispatch({ type: "SET_INSTRUCTIONS", value: e.target.value })}
          rows={8}
          placeholder="How should this agent behave? What personality, constraints, or context should it have?"
          className="w-full px-3 py-2 text-sm rounded-md bg-white/50 dark:bg-neutral-800/50 backdrop-blur-sm border border-neutral-300/60 dark:border-neutral-700/60 focus:ring-2 focus:ring-neutral-500/60 focus:border-transparent text-neutral-900 dark:text-neutral-100 transition-colors resize-y"
        />
        <p className="mt-1 text-xs text-neutral-500 dark:text-neutral-400">
          Instructions entered here are automatically included in the agent's prompt every time it runs.
        </p>
      </div>
    </div>
  );
}
