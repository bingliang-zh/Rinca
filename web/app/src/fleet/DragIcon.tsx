/* A drag handle has to read as "press and move". A vertical ellipsis reads as
   a menu, and a text glyph renders differently per font, so both handles draw
   the same six dots and inherit the surrounding colour. */
import styles from "./styles/shell.module.css";

export default function DragIcon() {
  return <svg className={styles.dragIcon} viewBox="0 0 16 16" aria-hidden="true">
    <circle cx="6" cy="3.5" r="1.15" /><circle cx="10" cy="3.5" r="1.15" />
    <circle cx="6" cy="8" r="1.15" /><circle cx="10" cy="8" r="1.15" />
    <circle cx="6" cy="12.5" r="1.15" /><circle cx="10" cy="12.5" r="1.15" />
  </svg>;
}
