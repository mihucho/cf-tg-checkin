import type { InputHTMLAttributes, ReactNode } from "react";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  fromSelectValue,
  toSelectValue,
} from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";

interface FieldProps {
  id: string;
  label: ReactNode;
  hint?: ReactNode;
  children: ReactNode;
}

/** 设置项字段包装：label + 控件 + 说明 */
export function SettingsField({ id, label, hint, children }: FieldProps) {
  return (
    <div className="field">
      <Label htmlFor={id}>{label}</Label>
      {children}
      {hint ? <p className="field-hint">{hint}</p> : null}
    </div>
  );
}

interface NumberControlProps {
  name: string;
  value: string;
  step?: string;
  min?: string;
  max?: string;
  onChange: (value: string) => void;
}

export function NumberControl({ name, value, step = "1", min, max, onChange }: NumberControlProps) {
  return (
    <Input
      id={`settings-${name}`}
      name={name}
      type="number"
      inputMode="decimal"
      step={step}
      min={min}
      max={max}
      value={value}
      onChange={(event) => onChange(event.target.value)}
    />
  );
}

interface TextControlProps {
  name: string;
  value: string;
  placeholder?: string;
  onChange: (value: string) => void;
  inputMode?: InputHTMLAttributes<HTMLInputElement>["inputMode"];
}

export function TextControl({ name, value, placeholder = "", onChange, inputMode }: TextControlProps) {
  return (
    <Input
      id={`settings-${name}`}
      name={name}
      type="text"
      autoComplete="off"
      spellCheck={false}
      inputMode={inputMode}
      placeholder={placeholder}
      value={value}
      onChange={(event) => onChange(event.target.value)}
    />
  );
}

interface SelectControlProps {
  name: string;
  value: string;
  options: Array<[string, string]>;
  onChange: (value: string) => void;
}

export function SelectControl({ name, value, options, onChange }: SelectControlProps) {
  return (
    <Select
      name={name}
      value={toSelectValue(value)}
      onValueChange={(next) => onChange(fromSelectValue(next))}
    >
      <SelectTrigger id={`settings-${name}`}>
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {options.map(([optionValue, label]) => (
          <SelectItem key={optionValue} value={toSelectValue(optionValue)}>
            {label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

interface SwitchFieldProps {
  label: ReactNode;
  name: string;
  checked: boolean;
  text: ReactNode;
  hint: ReactNode;
  onChange: (checked: boolean) => void;
}

/** 开关字段：外层 .field + .switch，内部用 shadcn Switch */
export function SwitchField({ label, name, checked, text, hint, onChange }: SwitchFieldProps) {
  return (
    <div className="field">
      <span className="field-label">{label}</span>
      <label className="switch">
        <Switch name={name} checked={checked} onCheckedChange={onChange} />
        <span className="switch-text">{text}</span>
      </label>
      <p className="field-hint">{hint}</p>
    </div>
  );
}
