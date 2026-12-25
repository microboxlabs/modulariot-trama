import { BRAND } from "../brand";
import { openExternal } from "./external";

export function Legal() {
  const link = (path: string, text: string) => (
    <a href={`${BRAND.site}/${path}`} onClick={(e) => {
      e.preventDefault();
      openExternal(e.currentTarget.href);
    }}>{text}</a>
  );
  return <p className="access-legal">Al continuar aceptas los {link("terms", "Términos")} y la {link("privacy", "Política de privacidad")}.</p>;
}
