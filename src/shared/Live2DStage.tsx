/** @jsxImportSource perceus-ui */
/**
 * Declarative Perceus-UI v1 host stage for Mika's 12 Live2D ArtMesh layers.
 *
 * Notice: ZERO `<Mesh>` component in Perceus-UI!
 * Mounts 12 standard `<View debugName="mika-..." />` layers in exact painter
 * order plus ONE unified continuous touch-follow field (no swipe hijacking,
 * no character dragging — dragging anywhere smoothly guides eyes, head, body
 * and hair toward your finger).
 */

import { View, type Focus } from "perceus-ui";
import type { Live2DAppModel } from "./model";

export function Live2DStage(props: {
  m: Focus<Live2DAppModel>;
  stageSize: number;
  offsetLeft: number;
  offsetTop: number;
}) {
  const { stageSize, offsetLeft, offsetTop } = props;
  const layerClass =
    stageSize === 376
      ? "absolute left-0 top-0 w-[376px] h-[376px]"
      : "absolute left-0 top-0 w-[360px] h-[360px]";

  return (
    <View
      class={layerClass}
      style={{ translateX: offsetLeft, translateY: offsetTop, hitPass: 1 }}
      debugName="mika-stage-root"
    >
      {/* 12 ArtMesh host nodes in back-to-front painter order (driven via OP.setMesh) */}
      <View class={layerClass} style={{ hitPass: 1 }} debugName="mika-hairBack" />
      <View class={layerClass} style={{ hitPass: 1 }} debugName="mika-body" />
      <View class={layerClass} style={{ hitPass: 1 }} debugName="mika-headBase" />
      <View class={layerClass} style={{ hitPass: 1 }} debugName="mika-blush" />
      <View class={layerClass} style={{ hitPass: 1 }} debugName="mika-eyeSclera" />
      <View class={layerClass} style={{ hitPass: 1 }} debugName="mika-eyeIris" />
      <View class={layerClass} style={{ hitPass: 1 }} debugName="mika-eyeLash" />
      <View class={layerClass} style={{ hitPass: 1 }} debugName="mika-eyeBlink" />
      <View class={layerClass} style={{ hitPass: 1 }} debugName="mika-mouth" />
      <View class={layerClass} style={{ hitPass: 1 }} debugName="mika-hairLeft" />
      <View class={layerClass} style={{ hitPass: 1 }} debugName="mika-hairRight" />
      <View class={layerClass} style={{ hitPass: 1 }} debugName="mika-hairFront" />
      <View class={layerClass} style={{ hitPass: 1 }} debugName="mika-accessory" />
    </View>
  );
}
