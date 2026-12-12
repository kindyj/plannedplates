import { ImageManipulator, SaveFormat } from 'expo-image-manipulator';
import * as ImagePicker from 'expo-image-picker';
import { Platform } from 'react-native';

// The most photos one reading takes, as the server allows.
export const MOST_PHOTOS = 10;
// Each photo is shrunk on the device to this many pixels on its longest side
// and saved as a JPEG before it is sent: a close-up of food reads well at this
// size, which is within what the server takes.
const SIDE = 1280;
const QUALITY = 0.7;

// A photo ready to send: a small JPEG in base64, which also shows it on screen.
export type Photo = { data: string; uri: string };

async function shrink(uri: string): Promise<Photo> {
  // Large photos are scaled down as they are decoded, so the full-size image is never held.
  const context = ImageManipulator.manipulate(uri, { maxWidth: SIDE, maxHeight: SIDE });
  try {
    const image = await context.renderAsync();
    try {
      const saved = await image.saveAsync({ format: SaveFormat.JPEG, compress: QUALITY, base64: true });
      if (!saved.base64) throw new Error('No image data.');
      return { data: saved.base64, uri: `data:image/jpeg;base64,${saved.base64}` };
    } finally {
      image.release();
    }
  } finally {
    context.release();
  }
}

// Lets the person choose up to `room` photos, or take one, and shrinks each.
// `more` says that more were chosen than there was room for; the rest are
// left out. On the website the browser's own file picker opens, which on a
// phone also offers the camera.
export async function pickPhotos(from: 'library' | 'camera', room: number): Promise<{ photos: Photo[]; more: boolean }> {
  const options: ImagePicker.ImagePickerOptions = { mediaTypes: ['images'], allowsMultipleSelection: from === 'library', selectionLimit: room };
  // The website needs no permission, and must open the picker straight from the tap.
  if (from === 'camera' && Platform.OS !== 'web') {
    const permission = await ImagePicker.requestCameraPermissionsAsync();
    if (!permission.granted) throw new Error('Allow PlannedPlates to use the camera in Settings to take a photo.');
  }
  const result = from === 'camera' ? await ImagePicker.launchCameraAsync(options) : await ImagePicker.launchImageLibraryAsync(options);
  if (result.canceled) return { photos: [], more: false };
  const photos: Photo[] = [];
  // One at a time, so only one full-size photo is decoded at once.
  for (const asset of result.assets.slice(0, room)) {
    try {
      photos.push(await shrink(asset.uri));
    } catch {
      throw new Error('A photo could not be opened. Try a JPEG or PNG photo.');
    }
  }
  return { photos, more: result.assets.length > room };
}
