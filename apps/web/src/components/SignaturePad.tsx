import * as React from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { cn } from "@/lib/utils";

export interface SignaturePadHandle {
  /** Returns the drawn signature as a base64 PNG (no data: prefix), or null if nothing was drawn. */
  toBase64: () => string | null;
  clear: () => void;
}

interface SignaturePadProps {
  className?: string;
  onChange?: (hasStrokes: boolean) => void;
}

function pointerPosition(canvas: HTMLCanvasElement, event: React.PointerEvent<HTMLCanvasElement>) {
  const rect = canvas.getBoundingClientRect();
  const scaleX = canvas.width / rect.width;
  const scaleY = canvas.height / rect.height;
  return { x: (event.clientX - rect.left) * scaleX, y: (event.clientY - rect.top) * scaleY };
}

type SignatureMode = "draw" | "type";

const CANVAS_WIDTH = 600;
const CANVAS_HEIGHT = 200;

/**
 * In-house signature capture — customer draws on a canvas, exported as a PNG stored against the booking. See FR-54/55.
 * Drawing needs a pointer, so a keyboard / screen-reader user can instead type their name, which is rendered onto the same canvas.
 */
export const SignaturePad = React.forwardRef<SignaturePadHandle, SignaturePadProps>(({ className, onChange }, ref) => {
  const canvasRef = React.useRef<HTMLCanvasElement>(null);
  const drawingRef = React.useRef(false);
  const [hasStrokes, setHasStrokes] = React.useState(false);
  const [mode, setMode] = React.useState<SignatureMode>("draw");
  const [typedName, setTypedName] = React.useState("");
  const nameInputId = React.useId();

  const getContext = () => canvasRef.current?.getContext("2d") ?? null;

  const clear = React.useCallback(() => {
    const canvas = canvasRef.current;
    const ctx = getContext();
    if (!canvas || !ctx) return;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    setTypedName("");
    setHasStrokes(false);
    onChange?.(false);
  }, [onChange]);

  React.useImperativeHandle(ref, () => ({
    clear,
    toBase64: () => {
      const canvas = canvasRef.current;
      if (!canvas || !hasStrokes) return null;
      return canvas.toDataURL("image/png").split(",")[1] ?? null;
    },
  }));

  React.useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.lineWidth = 3;
    ctx.lineCap = "round";
    ctx.strokeStyle = "#1e293b";
  }, []);

  const changeMode = (next: SignatureMode) => {
    clear();
    setMode(next);
  };

  const renderTypedName = (name: string) => {
    const canvas = canvasRef.current;
    const ctx = getContext();
    if (!canvas || !ctx) return;
    setTypedName(name);
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    const text = name.trim();
    if (text) {
      ctx.save();
      ctx.fillStyle = "#1e293b";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      let size = 64;
      do {
        ctx.font = `italic ${size}px Georgia, "Times New Roman", serif`;
        size -= 4;
      } while (ctx.measureText(text).width > canvas.width - 40 && size > 16);
      ctx.fillText(text, canvas.width / 2, canvas.height / 2);
      ctx.restore();
    }
    const signed = text.length > 0;
    if (signed !== hasStrokes) {
      setHasStrokes(signed);
      onChange?.(signed);
    }
  };

  const startDraw = (event: React.PointerEvent<HTMLCanvasElement>) => {
    const canvas = canvasRef.current;
    const ctx = getContext();
    if (!canvas || !ctx) return;
    canvas.setPointerCapture(event.pointerId);
    drawingRef.current = true;
    const { x, y } = pointerPosition(canvas, event);
    ctx.beginPath();
    ctx.moveTo(x, y);
  };

  const draw = (event: React.PointerEvent<HTMLCanvasElement>) => {
    if (!drawingRef.current) return;
    const canvas = canvasRef.current;
    const ctx = getContext();
    if (!canvas || !ctx) return;
    const { x, y } = pointerPosition(canvas, event);
    ctx.lineTo(x, y);
    ctx.stroke();
    if (!hasStrokes) {
      setHasStrokes(true);
      onChange?.(true);
    }
  };

  const endDraw = () => {
    drawingRef.current = false;
  };

  const isTyping = mode === "type";

  return (
    <div className={cn("space-y-2", className)}>
      <canvas
        ref={canvasRef}
        role="img"
        aria-label={isTyping ? `Signature preview: ${typedName.trim() || "empty"}` : "Signature drawing area"}
        width={CANVAS_WIDTH}
        height={CANVAS_HEIGHT}
        className={cn("w-full touch-none rounded-md border border-input bg-white", isTyping && "pointer-events-none")}
        onPointerDown={startDraw}
        onPointerMove={draw}
        onPointerUp={endDraw}
        onPointerLeave={endDraw}
      />
      {isTyping && (
        <div className="space-y-1.5">
          <Label htmlFor={nameInputId}>Type your full name to sign</Label>
          <Input id={nameInputId} autoComplete="name" maxLength={80} value={typedName} onChange={(e) => renderTypedName(e.target.value)} />
        </div>
      )}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-xs text-muted-foreground">
          {isTyping ? "Your typed name is used as your signature." : "Sign above using your mouse, stylus, or finger."}
        </p>
        <div className="flex gap-2">
          <Button type="button" size="sm" variant="ghost" onClick={() => changeMode(isTyping ? "draw" : "type")}>
            {isTyping ? "Draw instead" : "Type instead"}
          </Button>
          <Button type="button" size="sm" variant="outline" onClick={clear}>
            Clear
          </Button>
        </div>
      </div>
    </div>
  );
});
SignaturePad.displayName = "SignaturePad";
