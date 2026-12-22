import { BadRequestException, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';

/**
 * Fotos do aplicativo de abastecimento (ônibus, hodômetro, visor da bomba no início
 * e no fim do abastecimento, encerrante).
 * Ficam em disco, numa pasta por mês, fora do banco: são muitas e só se abrem para
 * conferir um registro. Em produção a pasta é um volume próprio do contêiner da API.
 */
@Injectable()
export class FuelPhotoStore {
  private readonly root: string;

  constructor(config: ConfigService) {
    this.root = resolve(config.get<string>('FUEL_PHOTO_DIR') || join(process.cwd(), 'storage', 'fuel'));
  }

  /** Grava a foto e devolve o caminho relativo guardado no registro. */
  async save(name: string, base64: string, at: Date): Promise<string> {
    const bytes = Buffer.from(base64, 'base64');
    // Só JPEG: o celular comprime a foto antes de guardar na fila.
    if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) throw new BadRequestException('A foto precisa ser JPEG');
    const month = `${at.getFullYear()}-${String(at.getMonth() + 1).padStart(2, '0')}`;
    const rel = `${month}/${name}.jpg`;
    const file = this.path(rel);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, bytes);
    return rel;
  }

  async read(rel: string): Promise<Buffer | null> {
    try {
      return await readFile(this.path(rel));
    } catch {
      return null;
    }
  }

  private path(rel: string): string {
    const file = resolve(this.root, rel);
    if (!file.startsWith(this.root + sep)) throw new BadRequestException('Caminho de foto inválido');
    return file;
  }
}
